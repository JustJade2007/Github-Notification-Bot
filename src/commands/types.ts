import type { BotDatabase } from '../db/database.js';
import {
  ApplicationCommandOptionType,
  InteractionResponseType,
  MessageFlags,
  type APIEmbed,
  type APIInteraction,
  type APIInteractionOption
} from '../discord/types.js';
import type { WorkerEnv } from '../env.js';
import type { GitHubClient } from '../github/client.js';

export interface CommandContext {
  db: BotDatabase;
  github: GitHubClient;
  env: WorkerEnv;
  executionCtx: ExecutionContext;
}

export interface CommandHandler {
  name: string;
  execute: (interaction: APIInteraction, ctx: CommandContext) => Promise<Response>;
  autocomplete?: (interaction: APIInteraction, ctx: CommandContext) => Promise<Response>;
  handleModal?: (interaction: APIInteraction, ctx: CommandContext) => Promise<Response>;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

export function ephemeralText(content: string): Response {
  return jsonResponse({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content,
      flags: MessageFlags.EPHEMERAL
    }
  });
}

export function ephemeralEmbed(embed: APIEmbed): Response {
  return jsonResponse({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [embed],
      flags: MessageFlags.EPHEMERAL
    }
  });
}

export function deferredEphemeral(): Response {
  return jsonResponse({
    type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      flags: MessageFlags.EPHEMERAL
    }
  });
}

export function ephemeralMessage(data: {
  content?: string;
  embeds?: APIEmbed[];
  components?: unknown[];
}): Response {
  return jsonResponse({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      ...data,
      flags: MessageFlags.EPHEMERAL
    }
  });
}

export function updateMessage(data: {
  content?: string;
  embeds?: APIEmbed[];
  components?: unknown[];
}): Response {
  return jsonResponse({
    type: InteractionResponseType.UPDATE_MESSAGE,
    data
  });
}

export function deferredUpdateMessage(): Response {
  return jsonResponse({
    type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE
  });
}

export function modalResponse(customId: string, title: string, components: unknown[]): Response {
  return jsonResponse({
    type: InteractionResponseType.MODAL,
    data: {
      custom_id: customId,
      title: title.slice(0, 45),
      components
    }
  });
}

export function autocompleteResult(
  choices: Array<{ name: string; value: string }>
): Response {
  return jsonResponse({
    type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
    data: { choices: choices.slice(0, 25) }
  });
}

export function getSubcommandAndOptions(interaction: APIInteraction): {
  subcommand: string | null;
  options: APIInteractionOption[];
} {
  const top = interaction.data?.options ?? [];
  const first = top[0];
  if (first && first.type === ApplicationCommandOptionType.SUB_COMMAND) {
    return {
      subcommand: first.name,
      options: first.options ?? []
    };
  }
  return { subcommand: null, options: top };
}

export function getStringOption(
  options: APIInteractionOption[],
  name: string
): string | null {
  const found = options.find((o) => o.name === name);
  return typeof found?.value === 'string' ? found.value : null;
}

export function getIntegerOption(
  options: APIInteractionOption[],
  name: string
): number | null {
  const found = options.find((o) => o.name === name);
  return typeof found?.value === 'number' ? found.value : null;
}

export function getBooleanOption(
  options: APIInteractionOption[],
  name: string
): boolean | null {
  const found = options.find((o) => o.name === name);
  return typeof found?.value === 'boolean' ? found.value : null;
}

export function getFocusedOption(
  options: APIInteractionOption[]
): { name: string; value: string } | null {
  const found = options.find((o) => o.focused);
  if (!found) return null;
  return {
    name: found.name,
    value: typeof found.value === 'string' ? found.value : ''
  };
}

export function getActorIdentity(interaction: APIInteraction): {
  userId: string;
  userTag: string;
} {
  const user = interaction.member?.user ?? interaction.user;
  const userId = user?.id ?? 'unknown';
  const userTag = user?.username ?? 'unknown';
  return { userId, userTag };
}
