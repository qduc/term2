/** Optional real operations not yet exposed by the native Session facade.
 * These injected domain capabilities do not create another Session/store. The owning
 * Session integration supplies them; absence always returns unavailable, never success.
 */
import type { DirectTaskControlResult } from '../session/background/background-types.js';

export type DirectCommandCapabilities = {
  controlTask?(
    taskId: string,
    action: 'cancel' | 'check_in' | 'foreground' | 'background',
  ): Promise<DirectTaskControlResult | { readonly ok: true }>;
  reset?(keepGoal: boolean): Promise<{ readonly sessionId: string }>;
};
