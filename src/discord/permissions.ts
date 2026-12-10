import { PermissionsBitField, type GuildMember } from 'discord.js';
import type { GuildConfig } from '../db/types.js';

/**
 * Returns true if the member has Administrator, ManageGuild, or the configured Bot Admin role.
 */
export function isBotAdmin(member: GuildMember | null, guildConfig: GuildConfig | null): boolean {
  if (!member) return false;
  if (member.permissions.has(PermissionsBitField.Flags.Administrator)) return true;
  if (member.permissions.has(PermissionsBitField.Flags.ManageGuild)) return true;
  if (guildConfig?.adminRoleId && member.roles.cache.has(guildConfig.adminRoleId)) {
    return true;
  }
  return false;
}

/**
 * Returns true only if the member has Discord Administrator permission.
 */
export function isStrictAdmin(member: GuildMember | null): boolean {
  if (!member) return false;
  return member.permissions.has(PermissionsBitField.Flags.Administrator);
}
