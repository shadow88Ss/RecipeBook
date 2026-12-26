// Add a profile (POST /v1/profiles): adult family member or child.
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import { createApiClient } from '../src/api/client';
import { profileCreatedSchema } from '../src/api/contracts/profile';
import { ProfileSettingsScreen } from '../src/features/misc/screens';
import { AddProfileScreen, addProfileFailureText, isUnder18, validateAddProfile } from '../src/features/profile/AddProfileScreen';
import { ApiError } from '../src/api/errors';
import { useProfiles } from '../src/profile/ProfileProvider';
import { PROFILE_A, PROFILE_B, profileDto, profilePage } from './helpers/fixtures';
import { json, sessionPayload, type Call } from './helpers/fakeServer';
import { renderApp } from './helpers/renderApp';

const PROFILE_C = '55555555-5555-4555-8555-555555555555';
const kidDto = (id: string, name: string) => ({ ...profileDto(id, name), is_child: true, date_of_birth: '2018-03-04' });
const freshSignIn = () => json(200, sessionPayload({ accessToken: 'fresh-token' }));
const apiError = (status: number, code: string, details?: object) => () => json(status, { error: { code, message: 'server text', requestId: 'rq-add', ...(details ? { details } : {}) } });
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/v1/profiles');
const signIns = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/auth/v1/token');
const lists = (calls: Call[]) => calls.filter((c) => c.method === 'GET' && new URL(c.url).pathname === '/v1/profiles');

function SelectedProbe() {
  const { selected } = useProfiles();
  return <Text testID="selected-profile">{selected?.display_name ?? 'none'}</Text>;
}

function AddApp({ onDone = jest.fn() }: { onDone?: () => void }) {
  return (
    <>
      <AddProfileScreen onDone={onDone} />
      <SelectedProbe />
    </>
  );
}

/** One adult (Sam, auto-selected); the POST answers with `postRoute`. */
async function renderAdd(postRoute: (call: Call) => Response | Promise<Response>, extra: Record<string, (call: Call) => Response> = {}, onDone = jest.fn()) {
  return renderApp(<AddApp onDone={onDone} />, {
    routes: {
      'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')])),
      'POST /v1/profiles': postRoute,
      ...extra,
    },
  });
}

async function fillChild(name = 'Kid', dob = '2018-03-04', consent = true) {
  await fireEvent.press(await screen.findByTestId('add-profile-kind-child'));
  await fireEvent.changeText(screen.getByTestId('add-profile-name'), name);
  await fireEvent.changeText(screen.getByTestId('add-profile-dob'), dob);
  if (consent) await fireEvent.press(screen.getByTestId('add-profile-consent-checkbox'));
}

async function fillAdult(name = 'Lee', dob = '') {
  await fireEvent.changeText(await screen.findByTestId('add-profile-name'), name);
  if (dob) await fireEvent.changeText(screen.getByTestId('add-profile-dob'), dob);
}

const submit = async () => fireEvent.press(screen.getByTestId('add-profile-submit'));

describe('validateAddProfile', () => {
  const today = '2026-12-07';
  it('accepts an adult with or without a date of birth, trimming the name', () => {
    expect(validateAddProfile({ kind: 'adult', name: '  Lee ', dateOfBirth: '', consent: false }, today)).toEqual({ ok: true, body: { kind: 'adult', display_name: 'Lee' } });
    expect(validateAddProfile({ kind: 'adult', name: 'Lee', dateOfBirth: '1990-01-31', consent: false }, today)).toEqual({ ok: true, body: { kind: 'adult', display_name: 'Lee', date_of_birth: '1990-01-31' } });
  });
  it('never sends consent for an adult, even if it was ticked', () => {
    const r = validateAddProfile({ kind: 'adult', name: 'Lee', dateOfBirth: '', consent: true }, today);
    expect(r.ok && r.body).toEqual({ kind: 'adult', display_name: 'Lee' });
  });
  it('accepts a child with a date of birth and consent', () => {
    expect(validateAddProfile({ kind: 'child', name: 'Kid', dateOfBirth: '2018-03-04', consent: true }, today)).toEqual({
      ok: true,
      body: { kind: 'child', display_name: 'Kid', date_of_birth: '2018-03-04', guardian_consent: true, guardian_consent_version: '2026-12-07' },
    });
  });
  it('rejects an empty or over-long name (1 to 200 characters after trimming)', () => {
    expect(validateAddProfile({ kind: 'adult', name: '   ', dateOfBirth: '', consent: false }, today)).toEqual({ ok: false, problems: ['addProfile.invalid.name'] });
    expect(validateAddProfile({ kind: 'adult', name: 'x'.repeat(201), dateOfBirth: '', consent: false }, today)).toEqual({ ok: false, problems: ['addProfile.invalid.name'] });
    expect(validateAddProfile({ kind: 'adult', name: ` ${'x'.repeat(200)} `, dateOfBirth: '', consent: false }, today).ok).toBe(true);
  });
  it('requires a date of birth and consent for a child', () => {
    expect(validateAddProfile({ kind: 'child', name: 'Kid', dateOfBirth: '', consent: false }, today)).toEqual({ ok: false, problems: ['addProfile.invalid.dobRequired', 'addProfile.invalid.consent'] });
  });
  it('rejects a malformed, impossible or future date', () => {
    const p = (dob: string) => validateAddProfile({ kind: 'adult', name: 'Lee', dateOfBirth: dob, consent: false }, today);
    expect(p('7/12/1990')).toEqual({ ok: false, problems: ['addProfile.invalid.dobFormat'] });
    expect(p('1990-02-30')).toEqual({ ok: false, problems: ['addProfile.invalid.dobFormat'] });
    expect(p('2026-12-08')).toEqual({ ok: false, problems: ['addProfile.invalid.dobFuture'] });
  });
  it('applies the under-18 rule both ways', () => {
    expect(validateAddProfile({ kind: 'child', name: 'K', dateOfBirth: '2008-12-07', consent: true }, today)).toEqual({ ok: false, problems: ['addProfile.invalid.childAge'] });
    expect(validateAddProfile({ kind: 'child', name: 'K', dateOfBirth: '2008-12-08', consent: true }, today).ok).toBe(true);
    expect(validateAddProfile({ kind: 'child', name: 'K', dateOfBirth: today, consent: true }, today).ok).toBe(true);
    expect(validateAddProfile({ kind: 'adult', name: 'L', dateOfBirth: '2008-12-08', consent: false }, today)).toEqual({ ok: false, problems: ['addProfile.invalid.adultAge'] });
    expect(validateAddProfile({ kind: 'adult', name: 'L', dateOfBirth: '2008-12-07', consent: false }, today).ok).toBe(true);
  });
  it('isUnder18 turns false on the 18th birthday', () => {
    expect(isUnder18('2000-06-15', '2018-06-14')).toBe(true);
    expect(isUnder18('2000-06-15', '2018-06-15')).toBe(false);
  });
});

describe('Add a profile: form', () => {
  it('shows the consent statement and a required date of birth only for a child', async () => {
    await renderAdd(() => json(500, {}));
    expect(await screen.findByTestId('add-profile-screen')).toBeTruthy();
    expect(screen.queryByTestId('add-profile-consent')).toBeNull();
    expect(screen.getByLabelText('Date of birth (optional, YYYY-MM-DD)')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('add-profile-kind-child'));
    expect(screen.getByTestId('add-profile-consent')).toBeTruthy();
    expect(screen.getByLabelText('Date of birth (YYYY-MM-DD)')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: /I am this child's parent or legal guardian, and I consent/ })).toBeTruthy();
    expect(screen.getByTestId('add-profile-kind-child').props.accessibilityState).toMatchObject({ selected: true });
    await fireEvent.press(screen.getByTestId('add-profile-kind-adult'));
    expect(screen.queryByTestId('add-profile-consent')).toBeNull();
  });

  it('sends nothing for a child without consent or date of birth, and says why', async () => {
    const { server } = await renderAdd(() => json(201, kidDto(PROFILE_B, 'Kid')));
    await fillChild('Kid', '', false);
    await submit();
    expect(screen.getByText("Enter the child's date of birth.")).toBeTruthy();
    expect(screen.getByText(/Tick the box to confirm you are the child's parent or legal guardian/)).toBeTruthy();
    expect(posts(server.calls)).toHaveLength(0);
  });

  it('withdraws consent when switching to Adult and back', async () => {
    const { server } = await renderAdd(() => json(201, kidDto(PROFILE_B, 'Kid')));
    await fillChild();
    expect(screen.getByTestId('add-profile-consent-checkbox').props.accessibilityState).toMatchObject({ checked: true });
    await fireEvent.press(screen.getByTestId('add-profile-kind-adult'));
    await fireEvent.press(screen.getByTestId('add-profile-kind-child'));
    expect(screen.getByTestId('add-profile-consent-checkbox').props.accessibilityState).toMatchObject({ checked: false });
    await submit();
    expect(screen.getByText(/Tick the box/)).toBeTruthy();
    expect(posts(server.calls)).toHaveLength(0);
  });

  it('sends nothing for an empty name or an adult under 18', async () => {
    const { server } = await renderAdd(() => json(201, profileDto(PROFILE_B, 'Lee')));
    await fillAdult('  ', '2020-01-01');
    await submit();
    expect(screen.getByText('Enter a name of 1 to 200 characters.')).toBeTruthy();
    expect(screen.getByText(/An adult profile is for someone 18 or older/)).toBeTruthy();
    expect(posts(server.calls)).toHaveLength(0);
  });
});

describe('Add a profile: success', () => {
  it('adds a child: sends only kind, name, date of birth and consent with an Idempotency-Key, and keeps the current profile selected', async () => {
    let listed: object[] = [profileDto(PROFILE_A, 'Sam')];
    const onDone = jest.fn();
    const { server } = await renderApp(<AddApp onDone={onDone} />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage(listed)),
        'POST /v1/profiles': () => {
          listed = [...listed, kidDto(PROFILE_B, 'Kid')];
          return json(201, kidDto(PROFILE_B, 'Kid'));
        },
      },
    });
    expect((await screen.findByTestId('selected-profile')).props.children).toBe('Sam');
    const listsBefore = lists(server.calls).length;
    await fillChild(' Kid ');
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(screen.getByText('Kid was added to your account.')).toBeTruthy();

    const [post] = posts(server.calls);
    expect(posts(server.calls)).toHaveLength(1);
    expect(post!.body).toEqual({ kind: 'child', display_name: 'Kid', date_of_birth: '2018-03-04', guardian_consent: true, guardian_consent_version: '2026-12-07' });
    expect(post!.headers['idempotency-key']).toMatch(/^profile-[a-z0-9-]{8,}$/);

    // The list was re-read after the create, and the selection did not jump
    // (one auto-selected profile became two: without the pin, nothing would be selected).
    await waitFor(() => expect(lists(server.calls).length).toBeGreaterThan(listsBefore));
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');
    expect(screen.queryByTestId('select-profile-screen')).toBeNull();

    expect(screen.getByRole('button', { name: 'Switch to Kid' })).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Stay on Sam' }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');
  });

  it('adds an adult and switches to it on request', async () => {
    let listed: object[] = [profileDto(PROFILE_A, 'Sam')];
    const onDone = jest.fn();
    const { server } = await renderApp(<AddApp onDone={onDone} />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage(listed)),
        'POST /v1/profiles': () => {
          listed = [...listed, profileDto(PROFILE_C, 'Lee')];
          return json(201, profileDto(PROFILE_C, 'Lee'));
        },
      },
    });
    await fillAdult('Lee', '1980-05-01');
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(posts(server.calls)[0]!.body).toEqual({ kind: 'adult', display_name: 'Lee', date_of_birth: '1980-05-01' });
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');
    await fireEvent.press(screen.getByTestId('add-profile-switch'));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('selected-profile').props.children).toBe('Lee');
  });

  it('keeps an explicitly chosen profile selected when several exist', async () => {
    let listed: object[] = [profileDto(PROFILE_A, 'Sam'), profileDto(PROFILE_B, 'Ana')];
    await renderApp(<AddApp />, {
      routes: {
        'GET /v1/profiles': () => json(200, profilePage(listed)),
        'POST /v1/profiles': () => {
          listed = [...listed, profileDto(PROFILE_C, 'Lee')];
          return json(201, profileDto(PROFILE_C, 'Lee'));
        },
      },
    });
    await fireEvent.press(await screen.findByTestId(`select-${PROFILE_B}`));
    await fillAdult('Lee');
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(screen.getByTestId('selected-profile').props.children).toBe('Ana');
    expect(screen.getByRole('button', { name: 'Stay on Ana' })).toBeTruthy();
  });
});

describe('Add a profile: recent sign-in for a child', () => {
  it('asks for the password on 403 reauthentication_required, signs in again and retries once with a new key', async () => {
    let attempts = 0;
    const { server } = await renderAdd(
      () => {
        attempts += 1;
        return attempts === 1 ? apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' })() : json(201, kidDto(PROFILE_B, 'Kid'));
      },
      { 'POST /auth/v1/token': freshSignIn },
    );
    await fillChild();
    await submit();
    expect(await screen.findByTestId('add-profile-reauth')).toBeTruthy();
    expect(screen.getByText(/Adding a child profile needs a recent sign-in/)).toBeTruthy();
    // The 403 itself is explained by the password step, not shown as an error.
    expect(screen.queryByTestId('add-profile-error')).toBeNull();
    expect(signIns(server.calls)).toHaveLength(0);

    await fireEvent.changeText(screen.getByTestId('add-profile-password'), 'correct horse');
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm and add profile' }));
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();

    const all = posts(server.calls);
    const [signIn] = signIns(server.calls);
    expect(all).toHaveLength(2);
    expect(signIn!.body).toMatchObject({ email: 'owner@example.test', password: 'correct horse' });
    expect(server.calls.indexOf(signIn!)).toBeLessThan(server.calls.indexOf(all[1]!));
    expect(all[1]!.headers.authorization).toBe('Bearer fresh-token');
    expect(all[1]!.headers['idempotency-key']).not.toBe(all[0]!.headers['idempotency-key']);
    expect(all[1]!.body).toEqual(all[0]!.body);
  });

  it('D-015: the password step is for a child only; it hides for Adult and returns for Child', async () => {
    const { server } = await renderAdd((call) => ((call.body as { kind?: string }).kind === 'child' ? apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' })() : json(201, profileDto(PROFILE_C, 'Lee'))), {
      'POST /auth/v1/token': freshSignIn,
    });
    await fillChild();
    await submit();
    expect(await screen.findByTestId('add-profile-reauth')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('add-profile-kind-adult'));
    expect(screen.queryByTestId('add-profile-reauth')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add profile' })).toBeTruthy();
    await fireEvent.press(screen.getByTestId('add-profile-kind-child'));
    expect(screen.getByTestId('add-profile-reauth')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm and add profile' })).toBeTruthy();
    // Adult submit after all: one request, no sign-in.
    await fireEvent.press(screen.getByTestId('add-profile-kind-adult'));
    await fireEvent.changeText(screen.getByTestId('add-profile-name'), 'Lee');
    await fireEvent.changeText(screen.getByTestId('add-profile-dob'), '');
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(signIns(server.calls)).toHaveLength(0);
    expect(posts(server.calls).map((c) => (c.body as { kind: string }).kind)).toEqual(['child', 'adult']);
  });

  it('stops on a wrong password: no second request, password cleared', async () => {
    const { server } = await renderAdd(apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' }), {
      'POST /auth/v1/token': () => json(400, { code: 'invalid_credentials', error_code: 'invalid_credentials', msg: 'Invalid login credentials' }),
    });
    await fillChild();
    await submit();
    await fireEvent.changeText(await screen.findByTestId('add-profile-password'), 'wrong');
    await submit();
    expect(await screen.findByText('That email and password did not match an account.')).toBeTruthy();
    expect(posts(server.calls)).toHaveLength(1);
    expect(screen.getByTestId('add-profile-password').props.value).toBe('');
  });

  it('asks for the password when it is left empty', async () => {
    const { server } = await renderAdd(apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' }));
    await fillChild();
    await submit();
    await screen.findByTestId('add-profile-reauth');
    await submit();
    expect(await screen.findByText('Enter your password.')).toBeTruthy();
    expect(signIns(server.calls)).toHaveLength(0);
    expect(posts(server.calls)).toHaveLength(1);
  });

  it('explains when the server still wants a fresh sign-in after the retry', async () => {
    await renderAdd(apiError(403, 'FORBIDDEN', { reason: 'reauthentication_required' }), { 'POST /auth/v1/token': freshSignIn });
    await fillChild();
    await submit();
    await fireEvent.changeText(await screen.findByTestId('add-profile-password'), 'pw');
    await submit();
    expect(await screen.findByText('Please confirm your password again and retry.')).toBeTruthy();
    expect(screen.queryByTestId('add-profile-done')).toBeNull();
  });
});

describe('Add a profile: every server refusal has a plain message and adds nothing', () => {
  it.each([
    ['400 invalid_display_name', apiError(400, 'VALIDATION_ERROR', { reason: 'invalid_display_name' }), 'Enter a name of 1 to 200 characters.'],
    ['400 invalid_date_of_birth', apiError(400, 'VALIDATION_ERROR', { reason: 'invalid_date_of_birth' }), 'Enter the date of birth as YYYY-MM-DD, for example 2015-04-23.'],
    ['400 invalid_idempotency_key', apiError(400, 'VALIDATION_ERROR', { reason: 'invalid_idempotency_key' }), 'This profile could not be added right now. Check your profiles, then try again.'],
    ['409 idempotency_resource_gone', apiError(409, 'CONFLICT', { reason: 'idempotency_resource_gone' }), 'This profile was removed. Check your profiles, then try again.'],
    ['400 date_of_birth_in_future', apiError(400, 'VALIDATION_ERROR', { reason: 'date_of_birth_in_future' }), 'The date of birth cannot be in the future.'],
    ['400 date_of_birth_required', apiError(400, 'VALIDATION_ERROR', { reason: 'date_of_birth_required' }), "Enter the child's date of birth."],
    ['400 guardian_consent_required', apiError(400, 'VALIDATION_ERROR', { reason: 'guardian_consent_required' }), /Tick the box to confirm/],
    ['400 guardian_consent_not_applicable', apiError(400, 'VALIDATION_ERROR', { reason: 'guardian_consent_not_applicable' }), /Consent is only asked for a child profile/],
    ['400 invalid_profile_kind', apiError(400, 'VALIDATION_ERROR', { reason: 'invalid_profile_kind' }), 'Choose Adult or Child, then try again.'],
    ['400 without a reason', apiError(400, 'VALIDATION_ERROR'), /Something you entered was not accepted/],
    ['422 child_age_out_of_range', apiError(422, 'UNPROCESSABLE', { reason: 'child_age_out_of_range' }), /A child profile is for someone under 18/],
    ['422 adult_age_out_of_range', apiError(422, 'UNPROCESSABLE', { reason: 'adult_age_out_of_range' }), /An adult profile is for someone 18 or older/],
    ['422 profile_limit_reached', apiError(422, 'UNPROCESSABLE', { reason: 'profile_limit_reached' }), /already has the most profiles allowed/],
    ['422 unknown reason', apiError(422, 'UNPROCESSABLE', { reason: 'something_new' }), /could not be added as entered/],
    ['403 without reauth', apiError(403, 'FORBIDDEN'), /not allowed to add this profile/],
    ['409 idempotency_key_reused', apiError(409, 'CONFLICT', { reason: 'idempotency_key_reused' }), /already sent with different details/],
    ['409 idempotency_request_in_progress', apiError(409, 'CONFLICT', { reason: 'idempotency_request_in_progress' }), 'Still saving, please wait a moment and try again.'],
    ['409 account_not_provisioned', apiError(409, 'CONFLICT', { reason: 'account_not_provisioned' }), /not fully set up yet\. Sign out and sign in again.*contact support/],
    ['409 unknown reason', apiError(409, 'CONFLICT', { reason: 'something_new' }), /could not be added right now/],
    ['409 without a reason', apiError(409, 'CONFLICT'), /could not be added right now/],
    ['500', apiError(500, 'INTERNAL'), 'Something went wrong on our side.'],
  ])('%s', async (_name, route, message) => {
    const { server } = await renderAdd(route);
    await fillChild();
    await submit();
    expect(await screen.findByTestId('add-profile-error')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText('server text')).toBeNull();
    expect(posts(server.calls)).toHaveLength(1);
    expect(screen.queryByTestId('add-profile-done')).toBeNull();
    expect(screen.queryByTestId('add-profile-reauth')).toBeNull();
    expect(screen.getByTestId('selected-profile').props.children).toBe('Sam');
  });

  it('401 signs the user out (the single 401 hook)', async () => {
    await renderAdd(apiError(401, 'UNAUTHENTICATED'));
    await fillAdult();
    await submit();
    expect(await screen.findByTestId('sign-in-screen')).toBeTruthy();
  });

  it('a new key per attempt, but the same key again when the outcome was unknown (offline)', async () => {
    let attempts = 0;
    const { server } = await renderAdd(() => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new TypeError('Network request failed'));
      if (attempts === 2) return apiError(422, 'UNPROCESSABLE', { reason: 'profile_limit_reached' })();
      return json(201, profileDto(PROFILE_C, 'Lee'));
    });
    await fillAdult('Lee');
    await submit();
    expect(await screen.findByText('You appear to be offline. Check your connection.')).toBeTruthy();
    await submit();
    expect(await screen.findByText(/most profiles allowed/)).toBeTruthy();
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    const keys = posts(server.calls).map((c) => c.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('keeps the same key after 409 idempotency_request_in_progress, and a new one after idempotency_key_reused', async () => {
    let attempts = 0;
    const { server } = await renderAdd(() => {
      attempts += 1;
      if (attempts === 1) return apiError(409, 'CONFLICT', { reason: 'idempotency_request_in_progress' })();
      if (attempts === 2) return apiError(409, 'CONFLICT', { reason: 'idempotency_key_reused' })();
      return json(201, profileDto(PROFILE_C, 'Lee'));
    });
    await fillAdult('Lee');
    await submit();
    expect(await screen.findByText('Still saving, please wait a moment and try again.')).toBeTruthy();
    await submit();
    expect(await screen.findByText(/already sent with different details/)).toBeTruthy();
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    const keys = posts(server.calls).map((c) => c.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it.each([
    ['409 idempotency_resource_gone', apiError(409, 'CONFLICT', { reason: 'idempotency_resource_gone' }), /This profile was removed/],
    ['400 invalid_idempotency_key', apiError(400, 'VALIDATION_ERROR', { reason: 'invalid_idempotency_key' }), /could not be added right now/],
  ])('a new key after %s', async (_name, refusal, message) => {
    let attempts = 0;
    const { server } = await renderAdd(() => {
      attempts += 1;
      return attempts === 1 ? refusal() : json(201, profileDto(PROFILE_C, 'Lee'));
    });
    await fillAdult('Lee');
    await submit();
    expect(await screen.findByText(message)).toBeTruthy();
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    const keys = posts(server.calls).map((c) => c.headers['idempotency-key']);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('a new key after account_not_provisioned (the API stores only 2xx answers)', async () => {
    let attempts = 0;
    const { server } = await renderAdd(() => {
      attempts += 1;
      return attempts === 1 ? apiError(409, 'CONFLICT', { reason: 'account_not_provisioned' })() : json(201, profileDto(PROFILE_C, 'Lee'));
    });
    await fillAdult('Lee');
    await submit();
    expect(await screen.findByText(/not fully set up yet/)).toBeTruthy();
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    const keys = posts(server.calls).map((c) => c.headers['idempotency-key']);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('does not reuse the key when the request changed after an offline attempt', async () => {
    let attempts = 0;
    const { server } = await renderAdd(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new TypeError('Network request failed')) : json(201, profileDto(PROFILE_C, 'Leo'));
    });
    await fillAdult('Lee');
    await submit();
    await screen.findByTestId('add-profile-error');
    await fireEvent.changeText(screen.getByTestId('add-profile-name'), 'Leo');
    await submit();
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    const keys = posts(server.calls).map((c) => c.headers['idempotency-key']);
    expect(keys[1]).not.toBe(keys[0]);
  });
});

describe('Add a profile: entry point on the Profile tab', () => {
  it('opens the add screen when pressed', async () => {
    const open = jest.fn();
    await renderApp(<ProfileSettingsScreen onAddProfile={open} />, { routes: { 'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')])) } });
    const button = await screen.findByRole('button', { name: 'Add a profile' });
    expect(button.props.accessibilityHint).toMatch(/family member or a child/);
    await fireEvent.press(button);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('Add a profile: client and contract', () => {
  it('sends the Idempotency-Key header only when given', async () => {
    const seen: Record<string, string>[] = [];
    const api = createApiClient({
      baseUrl: 'https://api.test.example',
      getAccessToken: async () => 'tok',
      onUnauthorized: () => undefined,
      fetch: (async (_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return json(201, kidDto(PROFILE_B, 'Kid'));
      }) as unknown as typeof fetch,
    });
    await api.request('/v1/profiles', { method: 'POST', body: {}, schema: profileCreatedSchema, idempotencyKey: 'k-1' });
    await api.request('/v1/profiles', { method: 'POST', body: {}, schema: profileCreatedSchema });
    expect(seen[0]!['Idempotency-Key']).toBe('k-1');
    expect(seen[1]!['Idempotency-Key']).toBeUndefined();
  });

  it('the 201 body is the GET /v1/profiles item shape', () => {
    expect(profileCreatedSchema.safeParse(kidDto(PROFILE_B, 'Kid')).success).toBe(true);
    expect(profileCreatedSchema.safeParse({ id: PROFILE_B, display_name: 'Kid' }).success).toBe(false);
  });

  it('accepts the extra account_id and created_at fields of the 201 body', () => {
    const body = { id: PROFILE_B, account_id: '22222222-2222-4222-8222-222222222222', display_name: 'Kid', is_child: true, date_of_birth: '2018-03-04', created_at: '2026-12-07T08:00:00Z', access_scope: 'full_management' };
    const parsed = profileCreatedSchema.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ id: PROFILE_B, display_name: 'Kid', is_child: true, access_scope: 'full_management' });
  });

  it('failure text never falls back to server wording', () => {
    expect(addProfileFailureText(new ApiError('validation', { reason: 'invalid_display_name' }))).toBe('Enter a name of 1 to 200 characters.');
    expect(addProfileFailureText(new Error('boom'))).toBe('Something went wrong.');
  });
});
