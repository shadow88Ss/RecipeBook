// D-011: on iOS the back button of every screen pushed over the tab group was
// labelled "(tabs)" (the group's route name). The app stack shows only the
// chevron instead.
import type { ReactElement } from 'react';

import AppLayout from '../src/app/(app)/_layout';

it('app stack never shows a route name as the back-button label', () => {
  const stack = AppLayout() as ReactElement<{ screenOptions?: Record<string, unknown> }>;
  expect(stack.props.screenOptions).toEqual(expect.objectContaining({ headerBackButtonDisplayMode: 'minimal' }));
});
