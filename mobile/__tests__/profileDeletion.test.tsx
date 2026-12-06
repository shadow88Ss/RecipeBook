// Privacy P2 — delete one Profile (DELETE /v1/profiles/:id, docs/30_API.md §34).
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import { ProfileSettingsScreen } from '../src/features/misc/screens';
import { DeleteProfileScreen, profileAfterDeletion } from '../src/features/profile/DeleteProfileScreen';
import { useProfiles } from '../src/profile/ProfileProvider';
import { mayOfferProfileDeletion } from '../src/profile/scope';
import { PROFILE_A, PROFILE_B, profileDto, profilePage } from './helpers/fixtures';
import { json, sessionPayload, type Call } from './helpers/fakeServer';
import { renderApp } from './helpers/renderApp';

const PROFILE_C = '55555555-5555-4555-8555-555555555555';
const child = (id: string, name: string, scope = 'full_management') => ({ ...profileDto(id, name, scope), is_child: true });
const freshSignIn = () => json(200, sessionPayload({ accessToken: 'fresh-token' }));
const apiError = (status: number, code: string, details?: object) => () => json(status, { error: { code, message: 'server text', requestId: 'rq-p2', ...(details ? { details } : {}) } });
const callsTo = (calls: Call[], method: string, path: string) => calls.filter((c) => c.method === method && new URL(c.url).pathname === path);
const profilePath = (id: string) => `/v1/profiles/${id}`;

function SelectedProbe() {
  const { selected } = useProfiles();
  return <Text testID="selected-profile">{selected?.display_name ?? 'none'}</Text>;
}

function DeleteApp({ onDone = jest.fn() }: { onDone?: () => void }) {
  return (
    <>
      <DeleteProfileScreen onDone={onDone} />
      <SelectedProbe />
    </>
  );
}

async function confirmAndSubmit(password = 'correct horse') {
  await fireEvent.changeText(await screen.findByTestId('delete-profile-password'), password);
  await fireEvent.changeText(screen.getByTestId('delete-profile-confirm'), 'DELETE');
  await fireEvent.press(screen.getByTestId('delete-profile-submit'));
}

/** One adult Profile (auto-selected); the DELETE answers with `deleteRoute`. */
async function renderSingle(deleteRoute: (call: Call) => Response) {
  return renderApp(<DeleteApp />, {
    routes: {
      'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')])),
      'POST /auth/v1/token': freshSignIn,
      [`DELETE ${profilePath(PROFILE_A)}`]: deleteRoute,
    },
  });
}

describe('Delete this profile: success', () => {
  it('re-signs in, deletes the selected child profile, drops its cache and switches to the account adult profile', async () => {
    // Three profiles, so after the delete two remain and nothing is auto-selected:
    // landing on Sam proves the explicit switch to the account's adult profile.
    let listed = [child(PROFILE_C, 'Ada'), profileDto(PROFILE_A, 'Sam'), child(PROFILE_B, 'Kid')];
    const onDone = jest.fn();
    const { server, queryClient } = await renderApp(<DeleteApp onDone={onDone} />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage(listed)),
        'POST /auth/v1/token': freshSignIn,
        [`DELETE ${profilePath(PROFILE_B)}`]: () => {
          listed = listed.filter((p) => p.id !== PROFILE_B);
          return new Response(null, { status: 204 });
        },
      },
    });
    // Several profiles: the user picks the child first.
    await fireEvent.press(await screen.findByTestId(`select-${PROFILE_B}`));
    expect(await screen.findByTestId('delete-profile-target')).toBeTruthy();
    expect(screen.getByTestId('selected-profile').props.children).toBe('Kid');
    queryClient.setQueryData(['recipes', PROFILE_B, ''], { data: [] });
    queryClient.setQueryData(['recipes', PROFILE_A, ''], { data: [] });
    const listsBefore = callsTo(server.calls, 'GET', '/v1/profiles').length;

    await confirmAndSubmit();
    expect(await screen.findByTestId('delete-profile-done')).toBeTruthy();
    expect(screen.getByTestId('delete-profile-next').props.children).toBe('You are now viewing Sam.');
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');

    const signIn = callsTo(server.calls, 'POST', '/auth/v1/token');
    const del = callsTo(server.calls, 'DELETE', profilePath(PROFILE_B));
    expect(signIn).toHaveLength(1);
    expect(signIn[0]!.body).toMatchObject({ email: 'owner@example.test', password: 'correct horse' });
    expect(del).toHaveLength(1);
    expect(del[0]!.body).toEqual({ confirm: 'DELETE' });
    expect(del[0]!.headers.authorization).toBe('Bearer fresh-token');
    expect(server.calls.indexOf(signIn[0]!)).toBeLessThan(server.calls.indexOf(del[0]!));

    // The profile list is re-read after the delete, and the deleted profile's cache is gone.
    await waitFor(() => expect(callsTo(server.calls, 'GET', '/v1/profiles').length).toBeGreaterThan(listsBefore));
    const lastList = callsTo(server.calls, 'GET', '/v1/profiles').at(-1)!;
    expect(server.calls.indexOf(lastList)).toBeGreaterThan(server.calls.indexOf(del[0]!));
    expect(queryClient.getQueryData(['recipes', PROFILE_B, ''])).toBeUndefined();
    expect(queryClient.getQueryData(['recipes', PROFILE_A, ''])).toEqual({ data: [] });

    await fireEvent.press(screen.getByTestId('delete-profile-continue'));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('sends the user to choose a profile when no single profile is left to switch to', async () => {
    let listed = [profileDto(PROFILE_A, 'Sam'), child(PROFILE_B, 'Kid', 'pediatric_weight_management'), child(PROFILE_C, 'Ada', 'view_only')];
    // The account deletes adult Sam; the two children left are both grants, so the user picks one.
    await renderApp(<DeleteApp />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage(listed)),
        'POST /auth/v1/token': freshSignIn,
        [`DELETE ${profilePath(PROFILE_A)}`]: () => {
          listed = listed.filter((p) => p.id !== PROFILE_A);
          return new Response(null, { status: 204 });
        },
      },
    });
    await fireEvent.press(await screen.findByTestId(`select-${PROFILE_A}`));
    await confirmAndSubmit();
    expect(await screen.findByTestId('select-profile-screen')).toBeTruthy();
    expect(screen.queryByTestId(`profile-${PROFILE_A}`)).toBeNull();
    expect(screen.getByTestId(`profile-${PROFILE_B}`)).toBeTruthy();
    expect(screen.getByTestId(`profile-${PROFILE_C}`)).toBeTruthy();
  });
});

describe('Delete this profile: confirmation', () => {
  it('calls nothing until DELETE is typed exactly and a password is entered', async () => {
    const { server } = await renderSingle(() => new Response(null, { status: 204 }));
    await fireEvent.changeText(await screen.findByTestId('delete-profile-password'), 'pw');
    await fireEvent.press(screen.getByTestId('delete-profile-submit'));
    await fireEvent.changeText(screen.getByTestId('delete-profile-confirm'), 'delete');
    await fireEvent.press(screen.getByTestId('delete-profile-submit'));
    expect(callsTo(server.calls, 'POST', '/auth/v1/token')).toHaveLength(0);
    expect(callsTo(server.calls, 'DELETE', profilePath(PROFILE_A))).toHaveLength(0);

    // DELETE typed but the password cleared: asks for it, still calls nothing.
    await fireEvent.changeText(screen.getByTestId('delete-profile-password'), '');
    await fireEvent.changeText(screen.getByTestId('delete-profile-confirm'), 'DELETE');
    await fireEvent.press(screen.getByTestId('delete-profile-submit'));
    expect(await screen.findByText('Enter your password.')).toBeTruthy();
    expect(callsTo(server.calls, 'POST', '/auth/v1/token')).toHaveLength(0);
    expect(callsTo(server.calls, 'DELETE', profilePath(PROFILE_A))).toHaveLength(0);
  });

  it('stops on a wrong password: no delete, still signed in, password cleared', async () => {
    const { server } = await renderApp(<DeleteApp />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')])),
        'POST /auth/v1/token': () => json(400, { code: 'invalid_credentials', error_code: 'invalid_credentials', msg: 'Invalid login credentials' }),
      },
    });
    await confirmAndSubmit('wrong');
    expect(await screen.findByText('That email and password did not match an account.')).toBeTruthy();
    expect(callsTo(server.calls, 'DELETE', profilePath(PROFILE_A))).toHaveLength(0);
    expect(screen.getByTestId('delete-profile-screen')).toBeTruthy();
    expect(screen.getByTestId('delete-profile-password').props.value).toBe('');
  });
});

describe('Delete this profile: refusals keep the profile and explain', () => {
  it.each([
    ['403 reauthentication_required', apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' }), 'Please confirm your password again and retry.'],
    ['403 grant holder (not the owner)', apiError(403, 'FORBIDDEN'), /Only the account that owns this profile can delete it/],
    ['404', apiError(404, 'NOT_FOUND'), /could not be found, or you do not own it/],
    ['409 profile_has_shared_records', apiError(409, 'CONFLICT', { reason: 'profile_has_shared_records' }), /uses records of this profile/],
    ['422 use_account_deletion', apiError(422, 'UNPROCESSABLE', { reason: 'use_account_deletion' }), /last adult profile on your account.*delete your account in More > Your data/],
  ])('%s', async (_name, route, message) => {
    const { server } = await renderSingle(route);
    await confirmAndSubmit();
    expect(await screen.findByTestId('delete-profile-error')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(callsTo(server.calls, 'DELETE', profilePath(PROFILE_A))).toHaveLength(1);
    // Still on the same profile, nothing switched, password not kept.
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');
    expect(screen.queryByTestId('delete-profile-done')).toBeNull();
    expect(screen.getByTestId('delete-profile-password').props.value).toBe('');
  });
});

describe('Delete this profile: entry point on the Profile tab', () => {
  async function renderSettings(profile: object) {
    const open = jest.fn();
    await renderApp(<ProfileSettingsScreen onDeleteProfile={open} />, {
      routes: { 'GET /v1/profiles': () => json(200, profilePage([profile])) },
    });
    await screen.findByTestId('profile-screen');
    return open;
  }

  it('is not offered for the account last adult profile (account deletion is used instead)', async () => {
    await renderSettings(profileDto(PROFILE_A, 'Sam'));
    expect(screen.queryByTestId('open-delete-profile')).toBeNull();
  });

  it('opens the delete screen when pressed', async () => {
    const open = await renderSettings(child(PROFILE_B, 'Kid', 'pediatric_weight_management'));
    await fireEvent.press(screen.getByTestId('open-delete-profile'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('is offered for a child profile (the server decides ownership)', async () => {
    await renderSettings(child(PROFILE_B, 'Kid', 'pediatric_weight_management'));
    expect(screen.getByTestId('open-delete-profile')).toBeTruthy();
  });

  it('is not offered for an adult profile shared read-only', async () => {
    await renderSettings(profileDto(PROFILE_A, 'Sam', 'view_only'));
    expect(screen.queryByTestId('open-delete-profile')).toBeNull();
  });
});

describe('mayOfferProfileDeletion', () => {
  const sam = { id: 'a', is_child: false, access_scope: 'full_management' };
  const lee = { id: 'b', is_child: false, access_scope: 'full_management' };
  const shared = { id: 'c', is_child: false, access_scope: 'view_only' };
  it('offers an owned adult only when another owned adult remains', () => {
    expect(mayOfferProfileDeletion(sam, [sam])).toBe(false);
    expect(mayOfferProfileDeletion(sam, [sam, shared])).toBe(false);
    expect(mayOfferProfileDeletion(sam, [sam, lee])).toBe(true);
  });
  it('never offers a shared adult; always offers a child', () => {
    expect(mayOfferProfileDeletion(shared, [sam, lee, shared])).toBe(false);
    expect(mayOfferProfileDeletion({ id: 'k', is_child: true, access_scope: 'pediatric_weight_management' }, [])).toBe(true);
  });
});

describe('profileAfterDeletion', () => {
  const sam = profileDto(PROFILE_A, 'Sam') as never;
  const kid = child(PROFILE_B, 'Kid') as never;
  const ada = child(PROFILE_C, 'Ada') as never;
  it('prefers the account own adult profile', () => {
    expect(profileAfterDeletion([kid, sam, ada], PROFILE_B)).toBe(sam);
  });
  it('falls back to the only profile left, else null', () => {
    expect(profileAfterDeletion([kid, ada], PROFILE_B)).toBe(ada);
    expect(profileAfterDeletion([sam, kid, ada], PROFILE_A)).toBeNull();
  });
});
