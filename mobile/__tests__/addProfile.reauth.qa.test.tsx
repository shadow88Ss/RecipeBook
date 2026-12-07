// QA (independent verification, 2026-12-07) — "Add a profile": the recent
// sign-in step is for a child only (33 §2.4; 30_API.md §35). An adult is
// never asked for a password, including after a child attempt asked for one.
import { fireEvent, screen } from '@testing-library/react-native';

import { AddProfileScreen } from '../src/features/profile/AddProfileScreen';
import { PROFILE_A, PROFILE_B, profileDto, profilePage } from './helpers/fixtures';
import { json, type Call } from './helpers/fakeServer';
import { renderApp } from './helpers/renderApp';

const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/v1/profiles');
const signIns = (calls: Call[]) => calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === '/auth/v1/token');
const reauth403 = () => json(403, { error: { code: 'FORBIDDEN', message: 'server text', requestId: 'rq', details: { reason: 'reauthentication_required' } } });

async function render(postRoute: (call: Call) => Response) {
  return renderApp(<AddProfileScreen onDone={jest.fn()} />, {
    routes: {
      'GET /v1/profiles': () => json(200, profilePage([profileDto(PROFILE_A, 'Sam')])),
      'POST /v1/profiles': postRoute,
    },
  });
}

describe('QA: re-authentication is for a child only', () => {
  it('an adult is added in one request with no password step', async () => {
    const { server } = await render(() => json(201, profileDto(PROFILE_B, 'Lee')));
    await fireEvent.changeText(await screen.findByTestId('add-profile-name'), 'Lee');
    await fireEvent.press(screen.getByTestId('add-profile-submit'));
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(screen.queryByTestId('add-profile-reauth')).toBeNull();
    expect(posts(server.calls)).toHaveLength(1);
    expect(signIns(server.calls)).toHaveLength(0);
  });

  // D-015 (open): the password card stays after switching to Adult and the
  // adult submit is blocked with "Enter your password." (no request is sent).
  // Marked `it.failing` until D-015 is fixed; the fix commit MUST change it back
  // to `it` (once the bug is fixed, `it.failing` turns red).
  it.failing('after a child attempt asked for the password, switching to Adult does not require it', async () => {
    const { server } = await render((call) => ((call.body as { kind?: string }).kind === 'child' ? reauth403() : json(201, profileDto(PROFILE_B, 'Lee'))));
    await fireEvent.press(await screen.findByTestId('add-profile-kind-child'));
    await fireEvent.changeText(screen.getByTestId('add-profile-name'), 'Kid');
    await fireEvent.changeText(screen.getByTestId('add-profile-dob'), '2018-03-04');
    await fireEvent.press(screen.getByTestId('add-profile-consent-checkbox'));
    await fireEvent.press(screen.getByTestId('add-profile-submit'));
    expect(await screen.findByTestId('add-profile-reauth')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('add-profile-kind-adult'));
    await fireEvent.changeText(screen.getByTestId('add-profile-name'), 'Lee');
    await fireEvent.changeText(screen.getByTestId('add-profile-dob'), '');
    await fireEvent.press(screen.getByTestId('add-profile-submit'));
    expect(await screen.findByTestId('add-profile-done')).toBeTruthy();
    expect(signIns(server.calls)).toHaveLength(0);
    expect(posts(server.calls).map((c) => (c.body as { kind: string }).kind)).toEqual(['child', 'adult']);
  });
});
