/** Bind native memory to one Session and re-adapt its leaves across generations. */
import { isDirectlyCallable, TOOL_NAME_RUN_CODE } from '../tools/system/run-code/index.js';
import type { AnyToolDefinition } from '../tools/types.js';
import type { DirectContextCapabilities, DirectContextPort } from '../session/capabilities.js';
import type { DirectMemoryCapability } from '../session/memory.js';
import { createDirectSessionMemory, type DirectSessionMemoryOptions } from './memory.js';
import type { AgentSurface, ProfileSelection } from './tool-contract.js';

export type DirectConfigMemoryBinding = ReturnType<typeof createDirectConfigMemoryBinding>;

/**
 * Capture source leaves at first enablement. Reconfiguration reuses them and
 * their stores against new surface gates, without rebuilding Session context.
 */
export function createDirectConfigMemoryBinding(options: Pick<DirectSessionMemoryOptions, 'workspace' | 'onWarning'>) {
  const leaves = new WeakMap<DirectMemoryCapability, readonly AnyToolDefinition[]>();
  return {
    bind(
      surface: AgentSurface,
      settings: ProfileSelection['settings'],
      port: DirectContextPort,
      capabilities: DirectContextCapabilities = {},
    ): DirectContextCapabilities {
      const previous = capabilities.memory;
      if (!previous || previous.access === 'none') {
        const definitions: AnyToolDefinition[] = [];
        const built = createDirectSessionMemory(
          {
            ...options,
            settings,
            subject: { kind: 'main' },
            offeredTools: surface.tools,
            adaptTool(definition) {
              definitions.push(definition);
              return surface.runtime.adaptTool(definition);
            },
          },
          port,
        );
        if (built.memory) leaves.set(built.memory, definitions);
        return { ...capabilities, ...built };
      }
      // Hidden scripted leaves still belong to every configured generation.
      const definitions = leaves.get(previous);
      if (!definitions) throw new Error('Session memory is not bound to this runtime');
      const adapted = definitions.map((definition) => surface.runtime.adaptTool(definition));
      const tools = surface.tools.some((tool) => tool.name === TOOL_NAME_RUN_CODE)
        ? adapted.filter((tool) => isDirectlyCallable(tool.spec))
        : adapted;
      const memory = { ...previous, tools };
      leaves.set(memory, definitions);
      return { ...capabilities, memory };
    },
  };
}
