import { homedir } from 'node:os';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { Term2Entry } from '../components/Term2Entry';
import { VersionWarning } from '../components/term2/VersionWarning';

export default async function Page() {
  await connection();
  const packaged = process.env.TERM2_PACKAGED_WEB === 'true';
  const homeFolder = packaged ? homedir() : undefined;
  const allowWrite = process.env.TERM2_WEB_ALLOW_WRITE === 'true';
  const { TERM2_WEB_UI_VERSION: uiVersion, TERM2_WEB_DAEMON_VERSION: daemonVersion } = process.env;
  const versionWarning =
    packaged && uiVersion && daemonVersion && uiVersion !== daemonVersion ? (
      <VersionWarning uiVersion={uiVersion} daemonVersion={daemonVersion} />
    ) : null;
  return (
    <Suspense fallback={null}>
      <Term2Entry
        homeFolder={homeFolder}
        allowWrite={allowWrite}
        uiVersion={packaged ? uiVersion : undefined}
        versionWarning={versionWarning}
      />
    </Suspense>
  );
}
