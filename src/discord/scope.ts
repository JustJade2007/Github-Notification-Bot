import type { GuildConfig } from '../db/types.js';
import { isBotAdmin, isBotDeveloper, isStrictAdmin } from './permissions.js';
import type { APIInteraction } from './types.js';

export const DM_SCOPE_PREFIX = 'dm:';
export const DM_POLL_INTERVAL_SECONDS = 600;

export function isDmScope(scopeId: string): boolean {
  return scopeId.startsWith(DM_SCOPE_PREFIX);
}

export function makeDmScopeId(userId: string): string {
  return `${DM_SCOPE_PREFIX}${userId.trim()}`;
}

export function getDmUserId(scopeId: string): string | null {
  if (!isDmScope(scopeId)) return null;
  const userId = scopeId.slice(DM_SCOPE_PREFIX.length).trim();
  return userId.length > 0 ? userId : null;
}

export interface InteractionScope {
  scopeId: string;
  isDm: boolean;
  userId: string;
}

export function resolveInteractionScope(interaction: APIInteraction): InteractionScope | null {
  if (interaction.guild_id) {
    return {
      scopeId: interaction.guild_id,
      isDm: false,
      userId: interaction.member?.user?.id ?? interaction.user?.id ?? ''
    };
  }

  const userId = interaction.user?.id?.trim();
  if (!userId) return null;

  return {
    scopeId: makeDmScopeId(userId),
    isDm: true,
    userId
  };
}

export function hasScopeAdminPermission(
  interaction: APIInteraction,
  guildConfig: GuildConfig | null
): boolean {
  if (!interaction.guild_id) {
    return Boolean(interaction.user?.id);
  }
  return isBotAdmin(interaction.member, guildConfig);
}

export function hasScopeStrictAdminPermission(interaction: APIInteraction): boolean {
  if (!interaction.guild_id) {
    return Boolean(interaction.user?.id);
  }
  return isStrictAdmin(interaction.member);
}

export function hasScopeDeveloperPermission(
  interaction: APIInteraction,
  guildConfig: GuildConfig | null
): boolean {
  if (!interaction.guild_id) {
    return Boolean(interaction.user?.id);
  }
  return isBotDeveloper(interaction.member, guildConfig);
}
