// Privacy layer — sign-up consent gate, data download and account deletion.
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import { YourDataScreen } from '../src/features/account/YourDataScreen';
import { PROFILE_A, PROFILE_B, profileDto, profilePage } from './helpers/fixtures';
import { json, sessionPayload, type Call } from './helpers/fakeServer';
import { renderApp } from './helpers/renderApp';

const oneProfile = () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')]));
const consentStatus = (missing: ('terms' | 'privacy')[]) => ({
  required: [
    { document: 'terms', version: '2026-11-30' },
    { document: 'privacy', version: '2026-11-30' },
  ],
  accepted: (['terms', 'privacy'] as const)
    .filter((d) => !missing.includes(d))
    .map((document) => ({
      document,
      version: '2026-11-30',
      accepted_at: '2026-11-30T10:00:00Z',
    })),
  missing: missing.map((document) => ({ document, version: '2026-11-30' })),
});
const freshSignIn = () => json(200, sessionPayload({ accessToken: 'fresh-token' }));
const exportBody = {
  format: 'myrecipebook-account-export',
  format_version: 1,
  account: { email: 'owner@example.test' },
  profiles: [],
};
const callsTo = (calls: Call[], method: string, path: string) => calls.filter((c) => c.method === method && new URL(c.url).pathname === path);
const Home = () => <Text testID="home">home</Text>;

describe('sign-up consent gate', () => {
  it('blocks the app until every missing document is accepted, then records each one', async () => {
    let missing: ('terms' | 'privacy')[] = ['terms', 'privacy'];
    const { server } = await renderApp(<Home />, {
      consentGate: true,
      routes: {
        'GET /v1/profiles': oneProfile,
        'GET /v1/account/consents': () => json(200, consentStatus(missing)),
        'POST /v1/account/consents': (call) => {
          const doc = (call.body as { document: 'terms' | 'privacy' }).document;
          missing = missing.filter((d) => d !== doc);
          return json(201, consentStatus(missing));
        },
      },
    });
    expect(await screen.findByTestId('consent-screen')).toBeTruthy();
    expect(screen.queryByTestId('home')).toBeNull();

    // Continue stays disabled until both boxes are ticked.
    await fireEvent.press(screen.getByTestId('accept-terms'));
    await fireEvent.press(screen.getByTestId('consent-continue'));
    expect(callsTo(server.calls, 'POST', '/v1/account/consents')).toHaveLength(0);

    await fireEvent.press(screen.getByTestId('accept-privacy'));
    await fireEvent.press(screen.getByTestId('consent-continue'));
    expect(await screen.findByTestId('home')).toBeTruthy();
    expect(callsTo(server.calls, 'POST', '/v1/account/consents').map((c) => c.body)).toEqual([
      { document: 'terms', version: '2026-11-30' },
      { document: 'privacy', version: '2026-11-30' },
    ]);
  });

  it('lets an account that already accepted straight in', async () => {
    await renderApp(<Home />, {
      consentGate: true,
      routes: {
        'GET /v1/profiles': oneProfile,
        'GET /v1/account/consents': () => json(200, consentStatus([])),
      },
    });
    expect(await screen.findByTestId('home')).toBeTruthy();
  });

  it('does not block against an API without the privacy layer (404)', async () => {
    await renderApp(<Home />, {
      consentGate: true,
      routes: { 'GET /v1/profiles': oneProfile },
    });
    expect(await screen.findByTestId('home')).toBeTruthy();
  });

  it('shows a retryable error instead of the app when the consent check fails', async () => {
    await renderApp(<Home />, {
      consentGate: true,
      routes: {
        'GET /v1/profiles': oneProfile,
        'GET /v1/account/consents': () =>
          json(500, {
            error: { code: 'INTERNAL', message: 'x', requestId: 'rq-c' },
          }),
      },
    });
    expect(await screen.findByTestId('consent-error')).toBeTruthy();
    expect(screen.queryByTestId('home')).toBeNull();
  });
});

describe('Your data: download', () => {
  it('re-signs in with the password, downloads the export and hands it to the share sheet', async () => {
    const share = jest.fn().mockResolvedValue(undefined);
    const { server } = await renderApp(<YourDataScreen share={share} />, {
      routes: {
        'GET /v1/profiles': oneProfile,
        'POST /auth/v1/token': freshSignIn,
        'GET /v1/account/export': () => json(200, exportBody),
      },
    });
    await fireEvent.changeText(await screen.findByTestId('reauth-password'), 'correct horse');
    await fireEvent.press(screen.getByTestId('export-submit'));
    expect(await screen.findByTestId('export-done')).toBeTruthy();

    const signIn = callsTo(server.calls, 'POST', '/auth/v1/token');
    expect(signIn).toHaveLength(1);
    expect(signIn[0]!.body).toMatchObject({
      email: 'owner@example.test',
      password: 'correct horse',
    });
    const exportCall = callsTo(server.calls, 'GET', '/v1/account/export')[0]!;
    expect(exportCall.headers.authorization).toBe('Bearer fresh-token');
    expect(server.calls.indexOf(signIn[0]!)).toBeLessThan(server.calls.indexOf(exportCall));

    expect(share).toHaveBeenCalledTimes(1);
    const [message, title] = share.mock.calls[0] as [string, string];
    expect(JSON.parse(message)).toEqual(exportBody);
    expect(title).toMatch(/^myrecipebook-export-\d{4}-\d{2}-\d{2}\.json$/);
    // The password is not kept on screen afterwards.
    expect(screen.getByTestId('reauth-password').props.value).toBe('');
  });

  it('asks for the password and calls nothing without it', async () => {
    const { server } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: { 'GET /v1/profiles': oneProfile },
    });
    await fireEvent.press(await screen.findByTestId('export-submit'));
    expect(await screen.findByText('Enter your password.')).toBeTruthy();
    expect(callsTo(server.calls, 'GET', '/v1/account/export')).toHaveLength(0);
    expect(callsTo(server.calls, 'POST', '/auth/v1/token')).toHaveLength(0);
  });

  it('stops on a wrong password, keeps the user signed in and downloads nothing', async () => {
    const share = jest.fn();
    const { server } = await renderApp(<YourDataScreen share={share} />, {
      routes: {
        'GET /v1/profiles': oneProfile,
        'POST /auth/v1/token': () =>
          json(400, {
            code: 'invalid_credentials',
            error_code: 'invalid_credentials',
            msg: 'Invalid login credentials',
          }),
      },
    });
    await fireEvent.changeText(await screen.findByTestId('reauth-password'), 'wrong');
    await fireEvent.press(screen.getByTestId('export-submit'));
    expect(await screen.findByText('That email and password did not match an account.')).toBeTruthy();
    expect(callsTo(server.calls, 'GET', '/v1/account/export')).toHaveLength(0);
    expect(share).not.toHaveBeenCalled();
    expect(screen.getByTestId('your-data-screen')).toBeTruthy();
  });

  it('explains a 403 (sign-in too old) as "confirm your password again"', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': oneProfile,
        'POST /auth/v1/token': freshSignIn,
        'GET /v1/account/export': () =>
          json(403, {
            error: {
              code: 'FORBIDDEN',
              message: 'Please sign in again to continue.',
              requestId: 'rq-1',
            },
          }),
      },
    });
    await fireEvent.changeText(await screen.findByTestId('reauth-password'), 'pw');
    await fireEvent.press(screen.getByTestId('export-submit'));
    expect(await screen.findByText('Please confirm your password again and retry.')).toBeTruthy();
  });
});

describe('Your data: delete account', () => {
  it('needs DELETE ACCOUNT typed out (D-019), re-signs in, deletes, then shows sign-in with a notice', async () => {
    const { server } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': oneProfile,
        'POST /auth/v1/token': freshSignIn,
        'DELETE /v1/account': () => new Response(null, { status: 204 }),
      },
    });
    await fireEvent.changeText(await screen.findByTestId('reauth-password'), 'correct horse');
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);

    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'delete');
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);

    // D-019: the profile-deletion word alone is not enough for the whole account.
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'DELETE');
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);

    // A single-profile account needs no extra tick.
    expect(screen.queryByTestId('delete-understand-all')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'DELETE ACCOUNT');
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(await screen.findByTestId('sign-in-screen')).toBeTruthy();
    expect(screen.getByTestId('account-deleted')).toBeTruthy();

    const del = callsTo(server.calls, 'DELETE', '/v1/account');
    expect(del).toHaveLength(1);
    expect(del[0]!.body).toEqual({ confirm: 'DELETE' });
    expect(del[0]!.headers.authorization).toBe('Bearer fresh-token');
  });

  it('keeps the account and explains when it shares records with another account (409)', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': oneProfile,
        'POST /auth/v1/token': freshSignIn,
        'DELETE /v1/account': () =>
          json(409, {
            error: { code: 'CONFLICT', message: 'shared', requestId: 'rq-2' },
          }),
      },
    });
    await fireEvent.changeText(await screen.findByTestId('reauth-password'), 'pw');
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'DELETE ACCOUNT');
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(await screen.findByTestId('delete-error')).toBeTruthy();
    expect(screen.getByText(/shares records with another account/)).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('your-data-screen')).toBeTruthy());
  });
});

// D-019: the owner wanted to delete one child profile, opened Your data and
// deleted the whole account. The section must name its scope, list the
// profiles, point to single-profile deletion and need more than "DELETE".
describe('Your data: delete account names its scope (D-019)', () => {
  const twoProfiles = () =>
    json(200, profilePage([profileDto(PROFILE_A, 'Safaa'), profileDto(PROFILE_B, 'Little One', 'pediatric_weight_management')]));
  const isDisabled = (testID: string) => screen.getByTestId(testID).props.accessibilityState?.disabled === true;
  // With more than one profile the app asks which one to view first (as in the real app).
  const pick = async (id: string) => fireEvent.press(await screen.findByTestId(`select-${id}`));

  it('says the whole account goes and lists every profile by name', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, { routes: { 'GET /v1/profiles': twoProfiles } });
    await pick(PROFILE_B);
    expect(await screen.findByTestId('delete-profile-list')).toBeTruthy();
    expect(screen.getByTestId('delete-scope').props.children).toMatch(/whole account, not just one profile/);
    expect(screen.getByText(/Safaa/)).toBeTruthy();
    expect(screen.getByText(/Little One/)).toBeTruthy();
    expect(screen.getByText('Only want to remove one profile? Go to Profile > Delete this profile.')).toBeTruthy();
  });

  it('leaves out an adult profile shared by someone else (not deleted with this account)', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: { 'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Safaa'), profileDto(PROFILE_B, 'Friend', 'view_only')])) },
    });
    await pick(PROFILE_A);
    expect(await screen.findByTestId('delete-profile-list')).toBeTruthy();
    expect(screen.queryByText(/Friend/)).toBeNull();
    expect(screen.queryByTestId('delete-understand-all')).toBeNull();
  });

  it('offers single-profile deletion instead: the Profile tab when no deletable profile is selected', async () => {
    const onRemoveOneProfile = jest.fn();
    await renderApp(<YourDataScreen share={jest.fn()} onRemoveOneProfile={onRemoveOneProfile} />, { routes: { 'GET /v1/profiles': twoProfiles } });
    // The account's only adult profile cannot be deleted on its own, so the Profile tab opens.
    await pick(PROFILE_A);
    await fireEvent.press(await screen.findByTestId('delete-one-profile-instead'));
    expect(onRemoveOneProfile).toHaveBeenCalledWith('profile');
  });

  it('the 2026-12-07 case: a child profile is selected, so "remove one profile" opens Delete this profile', async () => {
    const onRemoveOneProfile = jest.fn();
    await renderApp(<YourDataScreen share={jest.fn()} onRemoveOneProfile={onRemoveOneProfile} />, { routes: { 'GET /v1/profiles': twoProfiles } });
    await pick(PROFILE_B);
    await fireEvent.press(await screen.findByTestId('delete-one-profile-instead'));
    expect(onRemoveOneProfile).toHaveBeenCalledWith('delete-profile');
  });

  it('goes straight to Delete this profile when the selected profile can be deleted alone', async () => {
    const onRemoveOneProfile = jest.fn();
    await renderApp(<YourDataScreen share={jest.fn()} onRemoveOneProfile={onRemoveOneProfile} />, {
      routes: { 'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_B, 'Little One', 'pediatric_weight_management')])) },
    });
    expect(await screen.findByText(/Little One/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('delete-one-profile-instead'));
    expect(onRemoveOneProfile).toHaveBeenCalledWith('delete-profile');
  });

  it('with more than one profile, needs the tick as well as DELETE ACCOUNT and the password', async () => {
    const { server } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': twoProfiles,
        'POST /auth/v1/token': freshSignIn,
        'DELETE /v1/account': () => new Response(null, { status: 204 }),
      },
    });
    await pick(PROFILE_A);
    expect(await screen.findByTestId('delete-understand-all')).toBeTruthy();
    expect(screen.getByText('I understand all 2 profiles will be deleted')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('reauth-password'), 'correct horse');

    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'DELETE');
    expect(isDisabled('delete-submit')).toBe(true);
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), 'DELETE ACCOUNT');
    expect(isDisabled('delete-submit')).toBe(true);
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);

    await fireEvent.press(screen.getByTestId('delete-understand-all'));
    expect(isDisabled('delete-submit')).toBe(false);
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(await screen.findByTestId('sign-in-screen')).toBeTruthy();
    const del = callsTo(server.calls, 'DELETE', '/v1/account');
    expect(del).toHaveLength(1);
    // The API contract is unchanged: the body still says confirm: "DELETE".
    expect(del[0]!.body).toEqual({ confirm: 'DELETE' });
  });
});
