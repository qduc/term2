---
title: Model Catalog & Reasoning
description: Choosing models, listing available models, setting reasoning effort, and managing favorites.
---

## Specifying Models

You can select a model when starting term2 using the `-m` or `--model` flag:

```bash
# Model identifier
term2 -m gpt-5.1

# Provider and model combination
term2 -p openrouter -m anthropic/claude-3.7-sonnet

# Model with reasoning effort specified inline
term2 -m o3-mini:high
```

In an interactive session:
- Run `/model <model-name>` to switch models immediately.
- Press `Ctrl+O` or run bare `/model` to open the interactive Model Picker menu.

## Listing Available Models (`--list-models`)

term2 can query the live catalog of models available across all configured providers:

```bash
# List all available models
term2 --list-models

# Filter by a search term
term2 --list-models sonnet
term2 --list-models gpt-5

# Bypass disk cache and fetch fresh models from provider APIs
term2 --list-models --refresh
```

## Reasoning Effort (`-r`, `--reasoning`, `/effort`)

For models that support variable reasoning effort (such as OpenAI o1, o3, Grok, and thinking models), configure the reasoning level:

Supported levels: `default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`.

```bash
# Set at launch
term2 -r high

# Set in an interactive session
/effort medium

# Or open the reasoning menu directly with keyboard shortcut
Ctrl+T
```

`default` indicates that term2 will not send an explicit reasoning parameter to the API, allowing the provider or model default to take effect.

## Image input

For a known text-only model, Term2 replaces images in messages and tool results with text notices before sending the request. The saved chat keeps the originals. If a provider rejects image input before the response starts, Term2 can retry once without images, reusing the tool results.

If the model listing is missing or incorrect, set `agent.imageInputOverrides` in `settings.json`. Use the exact provider and model IDs, including any slashes in the model ID.

```json
{
  "agent": {
    "imageInputOverrides": {
      "local/chat": false,
      "openrouter/vendor/vision": true
    }
  }
}
```

Use `false` to omit images or `true` to try sending them. Remove an entry to use model discovery again. After an image capability rejection, Term2 remembers the restriction for that endpoint and model until you change the override or restart the process.

## Favorites & Nicknames

In the interactive model picker (`Ctrl+O`):
- **Provider column**. The model list and Favorites tab group models by provider.
- **Favorites (`Ctrl+F`)**: Mark a model as a favorite to put it at the top of the picker.
- **Nicknames (`Ctrl+N`)**: Assign a short name to a model (e.g. `sonnet` -> `openrouter/anthropic/claude-3.7-sonnet`). Use the nickname with `-m` to select the model without a catalog lookup.
