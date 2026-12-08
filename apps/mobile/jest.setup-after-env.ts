import { cleanup } from '@testing-library/react-native';

// @testing-library/react-native does not auto-register cleanup the way
// @testing-library/react's jest environment preset does — without this,
// components rendered in one test (and their timers/effects/subscriptions)
// stay mounted into the next test in the same file, causing cross-test
// interference.
afterEach(cleanup);
