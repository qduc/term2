/** Safe MCP configuration DTOs shared by the app and the private HTTP boundary. */
export type McpTransport = 'stdio' | 'http' | 'sse';
export type McpServerState = 'unknown' | 'connecting' | 'ready' | 'failed' | 'needs-auth';

export type McpServerView = {
  readonly name: string;
  readonly provenance: 'user' | 'project';
  readonly transport: McpTransport;
  readonly editable: boolean;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly clientId?: string;
  readonly clientMetadataUrl?: string;
  readonly redirectPorts?: readonly number[];
  /** Names only. Values and headers are deliberately never returned to a browser. */
  readonly envKeys: readonly string[];
  readonly headerKeys: readonly string[];
  readonly state: McpServerState;
  readonly toolCount: number;
  readonly error?: string;
};

/**
 * A partial user-config edit. Null clears a field or removes one env/header key;
 * omitted env/header keys retain their stored values.
 */
export type McpServerWrite = {
  readonly name: string;
  /** True only for Add; existing user/project names are rejected rather than silently reused. */
  readonly create?: boolean;
  readonly type?: McpTransport;
  readonly command?: string | null;
  readonly args?: readonly string[] | null;
  readonly cwd?: string | null;
  readonly url?: string | null;
  readonly clientId?: string | null;
  readonly clientMetadataUrl?: string | null;
  readonly redirectPorts?: readonly number[] | null;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly headers?: Readonly<Record<string, string | null>>;
};

export type McpServerList = {
  readonly servers: readonly McpServerView[];
  readonly notes: readonly string[];
  readonly userConfigPath: string;
};

export type McpLoginResult = {
  readonly server?: McpServerView;
  readonly authorizationUrl?: string;
};
