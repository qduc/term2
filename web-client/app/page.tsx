import { homedir } from 'node:os';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { Term2Entry } from '../components/Term2Entry';

export default async function Page() {
  await connection();
  const packaged = process.env.TERM2_PACKAGED_WEB === 'true';
  const homeFolder = packaged ? homedir() : undefined;
  const allowWrite = process.env.TERM2_WEB_ALLOW_WRITE === 'true';
  const { TERM2_WEB_UI_VERSION: uiVersion, TERM2_WEB_DAEMON_VERSION: daemonVersion } = process.env;
  const versionWarning =
    packaged && uiVersion && daemonVersion && uiVersion !== daemonVersion ? (
      <div role="status" className="bg-amber-50 px-4 py-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
        <strong>Version mismatch:</strong> Web UI {uiVersion}, daemon {daemonVersion}. You can keep working. When you’re
        ready, run <code>term2 daemon stop</code> and relaunch <code>term2-web</code>.
      </div>
    ) : null;
  return (
    <Suspense fallback={null}>
      <Term2Entry homeFolder={homeFolder} allowWrite={allowWrite} versionWarning={versionWarning} />
    </Suspense>
  );
}
