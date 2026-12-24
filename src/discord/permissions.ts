import type { GuildConfig } from '../db/types.js';
import type { APIGuildMember } from './types.js';

const ADMINISTRATOR_FLAG = 1n << 3n;
const MANAGE_GUILD_FLAG = 1n << 5n;
const VIEW_CHANNEL_FLAG = 1n << 10n;
const SEND_MESSAGES_FLAG = 1n << 11n;

function hasPermissionBit(member: APIGuildMember | undefined, flag: bigint): boolean {
  if (!member?.permissions) return false;
  try {
    return (BigInt(member.permissions) & flag) === flag;
  } catch {
    return false;
  }
}

function parseBitfield(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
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
 * Returns true if the member can use Developer Mode (/dev) in a server:
 * Bot Admins or members with the configured Developer Role.
 */
export function isBotDeveloper(
  member: APIGuildMember | undefined,
  guildConfig: GuildConfig | null
): boolean {
  if (!member) return false;
  if (isBotAdmin(member, guildConfig)) return true;
  if (guildConfig?.devRoleId && member.roles.includes(guildConfig.devRoleId)) {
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

export interface DiscordPermissionOverwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

export interface DiscordRolePermissions {
  id: string;
  permissions: string;
}

/**
 * Computes effective Discord channel permissions using Discord's overwrite hierarchy:
 * base (@everyone + roles) -> @everyone overwrite -> role overwrites -> member overwrite.
 */
export function computeChannelPermissions(params: {
  guildId: string;
  userId: string;
  memberRoles: string[];
  memberPermissions?: string;
  guildRoles: DiscordRolePermissions[];
  overwrites: DiscordPermissionOverwrite[];
}): { canView: boolean; canSend: boolean; effectivePermissions: bigint } {
  const roleMap = new Map(params.guildRoles.map((r) => [r.id, parseBitfield(r.permissions)]));
  let perms = roleMap.get(params.guildId) ?? 0n;
  for (const roleId of params.memberRoles) {
    perms |= roleMap.get(roleId) ?? 0n;
  }

  const memberBase = parseBitfield(params.memberPermissions);
  if ((perms & ADMINISTRATOR_FLAG) === ADMINISTRATOR_FLAG || (memberBase & ADMINISTRATOR_FLAG) === ADMINISTRATOR_FLAG) {
    return { canView: true, canSend: true, effectivePermissions: ~0n };
  }

  const everyoneOverwrite = params.overwrites.find((o) => o.id === params.guildId);
  if (everyoneOverwrite) {
    perms = (perms & ~parseBitfield(everyoneOverwrite.deny)) | parseBitfield(everyoneOverwrite.allow);
  }

  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const ow of params.overwrites) {
    if (ow.type === 0 && ow.id !== params.guildId && params.memberRoles.includes(ow.id)) {
      roleAllow |= parseBitfield(ow.allow);
      roleDeny |= parseBitfield(ow.deny);
    }
  }
  perms = (perms & ~roleDeny) | roleAllow;

  const memberOverwrite = params.overwrites.find((o) => o.type === 1 && o.id === params.userId);
  if (memberOverwrite) {
    perms = (perms & ~parseBitfield(memberOverwrite.deny)) | parseBitfield(memberOverwrite.allow);
  }

  const canView = (perms & VIEW_CHANNEL_FLAG) === VIEW_CHANNEL_FLAG;
  const canSend = canView && (perms & SEND_MESSAGES_FLAG) === SEND_MESSAGES_FLAG;
  return { canView, canSend, effectivePermissions: perms };
}
