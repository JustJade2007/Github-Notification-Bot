import type { GuildConfig } from '../db/types.js';
import type { APIGuildMember } from './types.js';

const ADMINISTRATOR_FLAG = 1n << 3n;
const MANAGE_GUILD_FLAG = 1n << 5n;

function hasPermissionBit(member: APIGuildMember | undefined, flag: bigint): boolean {
  if (!member?.permissions) return false;
  try {
    return (BigInt(member.permissions) & flag) === flag;
  } catch {
    return false;
  }
}

/**
 * Returns true if the member has Administrator, Manage Server, or the configured Bot Admin role.
 */
export function isBotAdmin(
  member: APIGuildMember | undefined,
  guildConfig: GuildConfig | null
): boolean {
  if (!member) return false;
  if (hasPermissionBit(member, ADMINISTRATOR_FLAG)) return true;
  if (hasPermissionBit(member, MANAGE_GUILD_FLAG)) return true;
  if (guildConfig?.adminRoleId && member.roles.includes(guildConfig.adminRoleId)) {
    return true;
  }
  return false;
}

/**
 * Returns true only if the member has Discord Administrator permission.
 */
export function isStrictAdmin(member: APIGuildMember | undefined): boolean {
  return hasPermissionBit(member, ADMINISTRATOR_FLAG);
}
