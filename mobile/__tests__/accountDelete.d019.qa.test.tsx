// D-019 QA (independent verification, not the author): extra coverage for the
// account-deletion guard on Your data — the route wiring of "Remove one
// profile instead", the exact confirm phrase, N with one adult and several
// children, and the submit staying disabled until the profile list is known.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, screen } from '@testing-library/react-native';

import YourDataRoute from '../src/app/(app)/your-data';
import { ACCOUNT_DELETE_WORD, YourDataScreen, profilesDeletedWithAccount } from '../src/features/account/YourDataScreen';
import { PROFILE_A, PROFILE_B, profileDto, profilePage } from './helpers/fixtures';
import { json, sessionPayload, type Call } from './helpers/fakeServer';
import { renderApp } from './helpers/renderApp';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
}));

const PROFILE_C = '55555555-5555-4555-8555-555555555555';
const callsTo = (calls: Call[], method: string, path: string) => calls.filter((c) => c.method === method && new URL(c.url).pathname === path);
const isDisabled = (testID: string) => screen.getByTestId(testID).props.accessibilityState?.disabled === true;
const pick = async (id: string) => fireEvent.press(await screen.findByTestId(`select-${id}`));
const freshSignIn = () => json(200, sessionPayload({ accessToken: 'fresh-token' }));
const oneAdult = () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')]));
const adultAndChild = () =>
  json(200, profilePage([profileDto(PROFILE_A, 'Safaa'), profileDto(PROFILE_B, 'Little One', 'pediatric_weight_management')]));

beforeEach(() => mockPush.mockReset());

describe('D-019 QA: "Remove one profile instead" route wiring', () => {
  it('both navigation targets are real routes in the app', () => {
    const app = join(__dirname, '..', 'src', 'app', '(app)');
    expect(existsSync(join(app, 'delete-profile.tsx'))).toBe(true);
    expect(existsSync(join(app, '(tabs)', 'profile.tsx'))).toBe(true);
  });

  it('with a child selected, the Your data route pushes /delete-profile', async () => {
    await renderApp(<YourDataRoute />, { routes: { 'GET /v1/profiles': adultAndChild } });
    await pick(PROFILE_B);
    await fireEvent.press(await screen.findByTestId('delete-one-profile-instead'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/delete-profile');
  });

  it('with the only adult selected (cannot be deleted alone), the route pushes /profile', async () => {
    await renderApp(<YourDataRoute />, { routes: { 'GET /v1/profiles': adultAndChild } });
    await pick(PROFILE_A);
    await fireEvent.press(await screen.findByTestId('delete-one-profile-instead'));
    expect(mockPush).toHaveBeenCalledWith('/profile');
  });

  it('pressing it never calls DELETE /v1/account', async () => {
    const { server } = await renderApp(<YourDataRoute />, { routes: { 'GET /v1/profiles': adultAndChild } });
    await pick(PROFILE_B);
    await fireEvent.press(await screen.findByTestId('delete-one-profile-instead'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);
  });
});

describe('D-019 QA: exact confirm phrase', () => {
  it.each([
    ['lowercase', 'delete account'],
    ['mixed case', 'Delete Account'],
    ['profile word only', 'DELETE'],
    ['no space', 'DELETEACCOUNT'],
    ['double inner space', 'DELETE  ACCOUNT'],
    ['extra word', 'DELETE MY ACCOUNT'],
  ])('refuses %s (%j)', async (_label, phrase) => {
    const { server } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: { 'GET /v1/profiles': oneAdult, 'POST /auth/v1/token': freshSignIn, 'DELETE /v1/account': () => new Response(null, { status: 204 }) },
    });
    await screen.findByTestId('delete-profile-list');
    await fireEvent.changeText(screen.getByTestId('reauth-password'), 'pw');
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), phrase);
    expect(isDisabled('delete-submit')).toBe(true);
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);
  });

  it('accepts surrounding whitespace (an iOS keyboard trailing space) and sends exactly { confirm: "DELETE" }', async () => {
    const { server } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: { 'GET /v1/profiles': oneAdult, 'POST /auth/v1/token': freshSignIn, 'DELETE /v1/account': () => new Response(null, { status: 204 }) },
    });
    await screen.findByTestId('delete-profile-list');
    await fireEvent.changeText(screen.getByTestId('reauth-password'), 'pw');
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), `  ${ACCOUNT_DELETE_WORD} `);
    expect(isDisabled('delete-submit')).toBe(false);
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(await screen.findByTestId('sign-in-screen')).toBeTruthy();
    const del = callsTo(server.calls, 'DELETE', '/v1/account');
    expect(del).toHaveLength(1);
    // api/src/domain/account/account.schemas.ts: z.object({ confirm: z.literal('DELETE') }).strict()
    expect(del[0]!.body).toStrictEqual({ confirm: 'DELETE' });
  });
});

describe('D-019 QA: N and the tick', () => {
  it('one adult and two children: N is 3 and all three are listed', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': () =>
          json(
            200,
            profilePage([
              profileDto(PROFILE_A, 'Safaa'),
              profileDto(PROFILE_B, 'Kid One', 'pediatric_weight_management'),
              profileDto(PROFILE_C, 'Kid Two', 'pediatric_weight_management'),
            ]),
          ),
      },
    });
    await pick(PROFILE_A);
    expect(await screen.findByText('I understand all 3 profiles will be deleted')).toBeTruthy();
    for (const id of [PROFILE_A, PROFILE_B, PROFILE_C]) expect(screen.getByTestId(`delete-profile-name-${id}`)).toBeTruthy();
  });

  it('the tick is an accessible checkbox with its state exposed', async () => {
    await renderApp(<YourDataScreen share={jest.fn()} />, { routes: { 'GET /v1/profiles': adultAndChild } });
    await pick(PROFILE_A);
    const box = await screen.findByTestId('delete-understand-all');
    expect(box.props.accessibilityRole).toBe('checkbox');
    expect(box.props.accessibilityState).toEqual(expect.objectContaining({ checked: false }));
    await fireEvent.press(box);
    expect(screen.getByTestId('delete-understand-all').props.accessibilityState).toEqual(expect.objectContaining({ checked: true }));
  });

  it('profilesDeletedWithAccount keeps owned adults and children, drops adults shared by another account', () => {
    const list = [
      { ...profileDto(PROFILE_A, 'Own'), access_scope: 'full_management' },
      { ...profileDto(PROFILE_B, 'Shared'), access_scope: 'view_only' },
      { ...profileDto(PROFILE_C, 'Kid', 'pediatric_weight_management') },
    ] as Parameters<typeof profilesDeletedWithAccount>[0];
    expect(profilesDeletedWithAccount(list).map((p) => p.display_name)).toEqual(['Own', 'Kid']);
  });
});

// While the list is first loading (or failed before any data arrived), the
// app's profile gate shows the profile picker, so Your data is not reachable.
// The reachable case is a background refetch that fails while the screen is open.
describe('D-019 QA: submit disabled when the profile list is not known', () => {
  it('a failed refetch shows the error and disables submit, even with phrase, tick and password', async () => {
    let fail = false;
    const { server, queryClient } = await renderApp(<YourDataScreen share={jest.fn()} />, {
      routes: {
        'GET /v1/profiles': () => (fail ? json(500, { error: { code: 'INTERNAL', message: 'boom', requestId: 'r' } }) : adultAndChild()),
        'POST /auth/v1/token': freshSignIn,
        'DELETE /v1/account': () => new Response(null, { status: 204 }),
      },
    });
    await pick(PROFILE_B);
    await fireEvent.press(await screen.findByTestId('delete-understand-all'));
    await fireEvent.changeText(screen.getByTestId('reauth-password'), 'pw');
    await fireEvent.changeText(screen.getByTestId('delete-confirm'), ACCOUNT_DELETE_WORD);
    expect(isDisabled('delete-submit')).toBe(false);

    fail = true;
    await act(async () => {
      await queryClient.refetchQueries();
    });
    expect(await screen.findByTestId('delete-profiles-error')).toBeTruthy();
    expect(isDisabled('delete-submit')).toBe(true);
    await fireEvent.press(screen.getByTestId('delete-submit'));
    expect(callsTo(server.calls, 'DELETE', '/v1/account')).toHaveLength(0);
  });
});
