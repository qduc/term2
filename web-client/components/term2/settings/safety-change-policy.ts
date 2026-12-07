import type { SettingsChange } from '../../../lib/term2/data/settings-writer';

const LOOSENING: Record<string, { value: unknown; title: string; description: string }> = {
  'sandbox.enabled': {
    value: false,
    title: 'Turn off the sandbox?',
    description:
      'Shell commands in read & write folders will run with your full user access, outside any sandbox. Read-only folders keep using it.',
  },
  'sandbox.readPolicy': {
    value: 'standard',
    title: 'Let sandboxed commands read more?',
    description: 'Sandboxed commands will be able to read your home folder and system settings, except credential files.',
  },
  'sandbox.allowNetworking': {
    value: true,
    title: 'Allow network access from the sandbox?',
    description: 'term2 will offer to let a sandboxed command reach a new network address after you confirm.',
  },
  'shell.unattendedEscapeReview': {
    value: true,
    title: 'Let commands leave the sandbox in Unattended mode?',
    description:
      'In Unattended mode the safety reviewer will be able to approve a command that runs outside the sandbox, without asking you.',
  },
};

/** These controls can still offer a reset when an older gateway omits the reset target. */
export function isSafetyResetKey(key: string): boolean {
  return Boolean(LOOSENING[key]) || key === 'shell.autoApproveMode';
}

/** Returns confirmation copy for changes that loosen safety, including resets to a looser or unknown default. */
export function safetyChangeConfirmation(
  changes: readonly SettingsChange[],
  stored: (key: string) => unknown,
  defaultValue: (key: string) => unknown,
): { title: string; description: string; confirmLabel: string } | undefined {
  const target = (change: SettingsChange) => change.value === null ? defaultValue(change.key) : change.value;
  if (changes.some((change) => change.key === 'shell.autoApproveMode' &&
    (target(change) === 'always' || (change.value === null && target(change) === undefined)))) {
    return {
      title: 'Approve everything by default?',
      description: 'New chats will run every command and file edit without asking. Use this only in trusted folders.',
      confirmLabel: 'Approve everything',
    };
  }
  for (const change of changes) {
    const risk = LOOSENING[change.key];
    if (!risk || stored(change.key) === risk.value) continue;
    const next = target(change);
    if (next === risk.value || (change.value === null && next === undefined)) {
      return { title: risk.title, description: risk.description, confirmLabel: 'Change setting' };
    }
  }
  return undefined;
}
