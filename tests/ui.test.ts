import { describe, expect, it } from 'vitest';
import {
  STATUS_REFRESH_BUTTON_ID,
  creditCommand,
  handleStatusRefresh,
  statusCommand
} from '../src/commands/info.js';
import type { CommandContext } from '../src/commands/types.js';
import {
  buildRuleBuilderMessage,
  buildSetupPanel,
  handleUiComponent,
  type RuleBuilderSession
} from '../src/commands/ui.js';
import { ALL_EVENT_TYPES, type GuildConfig, type TrackedAccount } from '../src/db/types.js';
import { InteractionResponseType } from '../src/discord/types.js';

interface ActionRowLike {
  type: number;
  components: Array<{
    type: number;
    custom_id?: string;
    label?: string;
    url?: string;
    disabled?: boolean;
    options?: Array<{ label: string; value: string; default?: boolean }>;
  }>;
}

const sampleGuildConfig: GuildConfig = {
  guildId: '100',
  defaultChannelId: '200',
  defaultWebhookId: '300',
  defaultWebhookTokenEnc: 'enc',
  adminRoleId: null,
  devRoleId: null,
  githubTokenEnc: null,
  pollIntervalSeconds: 120,
  deployBranch: 'release',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z'
};

const sampleAccounts: TrackedAccount[] = [
  {
    id: 1,
    guildId: '100',
    githubLogin: 'JustJade2007',
    accountType: 'user',
    lastEventId: null,
    etag: null,
    lastPolledAt: null,
    baselineInitialized: true,
    createdAt: '2026-01-01T00:00:00Z'
  }
];

function makeSession(overrides: Partial<RuleBuilderSession> = {}): RuleBuilderSession {
  return {
    sid: 'abcd1234',
    guildId: '100',
    userId: '500',
    expiresAt: Date.now() + 60_000,
    tab: 'basics',
    mode: 'create',
    name: '',
    accountLogin: '',
    accountScope: 'repos',
    events: ['commits', 'issue_created'],
    repoMode: 'all',
    repoList: [],
    branchMode: 'default',
    branchFilter: null,
    includePrereleases: false,
    roleIds: [],
    userIds: [],
    pingCooldownMinutes: 30,
    channelId: null,
    embedColor: null,
    showPreviews: true,
    messageTemplate: null,
    webhookName: null,
    imageUrl: null,
    enabled: true,
    ...overrides
  };
}

describe('interactive Discord UI builders', () => {
  it('renders /setup panel within Discord limits with PAT and GitHub App controls', () => {
    const panel = buildSetupPanel(sampleGuildConfig, sampleAccounts, undefined, {
      connectGitHubUrl: 'https://github.com/apps/my-bot/installations/new?state=abc'
    });
    const rows = panel.components as ActionRowLike[];

    expect(rows.length).toBeLessThanOrEqual(5);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.components[0]?.custom_id).toBe('ui:setup:channel');
    expect(rows[1]?.components[0]?.custom_id).toBe('ui:setup:interval');
    expect(rows[2]?.components.map((c) => c.custom_id)).toEqual([
      'ui:setup:add_account',
      'ui:setup:create_rule',
      'ui:setup:refresh',
      'ui:setup:done'
    ]);
    expect(rows[3]?.components.map((c) => c.custom_id ?? c.label)).toEqual([
      'ui:setup:set_pat',
      'Get GitHub PAT',
      'Install GitHub App'
    ]);
    expect(rows[3]?.components[1]?.url).toBe(
      'https://github.com/settings/personal-access-tokens/new'
    );
    expect(rows[3]?.components[2]?.url).toBe(
      'https://github.com/apps/my-bot/installations/new?state=abc'
    );

    const fields = panel.embeds[0]?.fields ?? [];
    expect(fields.find((f) => f.name === 'GitHub Token (PAT)')?.value).toContain('Not set');
    expect(fields.find((f) => f.name === 'GitHub App (Instant Updates)')?.value).toContain(
      'Install GitHub App'
    );

    const withPat = buildSetupPanel(
      { ...sampleGuildConfig, githubTokenEnc: 'encrypted-pat' },
      sampleAccounts,
      undefined,
      { installedAccounts: ['JustJade2007'] }
    );
    const withPatRows = withPat.components as ActionRowLike[];
    expect(withPatRows[3]?.components.map((c) => c.custom_id ?? c.label)).toEqual([
      'ui:setup:set_pat',
      'ui:setup:clear_pat',
      'Get GitHub PAT'
    ]);
    expect(withPatRows[3]?.components[0]?.label).toBe('Update GitHub PAT');
    expect(
      withPat.embeds[0]?.fields?.find((f) => f.name === 'GitHub Token (PAT)')?.value
    ).toContain('Configured');
    expect(
      withPat.embeds[0]?.fields?.find((f) => f.name === 'GitHub App (Instant Updates)')?.value
    ).toContain('`JustJade2007`');
  });

  it('restricts /setup PAT modal to Discord Administrators and opens modal for admins', async () => {
    const mockCtx = {
      db: {
        ensureGuildConfig: async () => sampleGuildConfig
      },
      env: {}
    } as unknown as CommandContext;

    // Manage Server (0x20) without Administrator (0x8) should be rejected
    const nonAdminRes = await handleUiComponent(
      {
        id: '1',
        application_id: '2',
        type: 3,
        token: 'tok',
        guild_id: '100',
        member: { permissions: '32', roles: [], user: { id: '500', username: 'mod' } },
        data: { custom_id: 'ui:setup:set_pat' }
      },
      mockCtx
    );
    const nonAdminBody = (await nonAdminRes.json()) as {
      type: number;
      data: { content: string };
    };
    expect(nonAdminBody.type).toBe(InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE);
    expect(nonAdminBody.data.content).toContain('Administrator');

    // Administrator (0x8) should open the PAT modal
    const adminRes = await handleUiComponent(
      {
        id: '2',
        application_id: '2',
        type: 3,
        token: 'tok',
        guild_id: '100',
        member: { permissions: '8', roles: [], user: { id: '500', username: 'admin' } },
        data: { custom_id: 'ui:setup:set_pat' }
      },
      mockCtx
    );
    const adminBody = (await adminRes.json()) as {
      type: number;
      data: { custom_id: string; title: string };
    };
    expect(adminBody.type).toBe(InteractionResponseType.MODAL);
    expect(adminBody.data.custom_id).toBe('ui:setup:pat_modal');
  });

  it('renders Basics & Events tab with all 17 events and disables Save until required fields are filled', () => {
    const incomplete = buildRuleBuilderMessage(makeSession(), sampleAccounts);
    const rows = incomplete.components as ActionRowLike[];

    expect(rows.length).toBeLessThanOrEqual(5);
    const eventSelect = rows[2]?.components[0];
    expect(eventSelect?.options).toHaveLength(ALL_EVENT_TYPES.length);
    expect(eventSelect?.options?.filter((o) => o.default).map((o) => o.value)).toEqual([
      'commits',
      'issue_created'
    ]);

    const saveBtn = rows[rows.length - 1]?.components.find((c) =>
      c.custom_id?.endsWith(':save')
    );
    expect(saveBtn?.disabled).toBe(true);

    const ready = buildRuleBuilderMessage(
      makeSession({ name: 'my-rule', accountLogin: 'JustJade2007' }),
      sampleAccounts
    );
    const readyRows = ready.components as ActionRowLike[];
    const scopeBtn = readyRows[3]?.components.find((c) =>
      c.custom_id?.endsWith(':toggle_scope')
    );
    expect(scopeBtn?.label).toBe("Scope: User's Repos");
    const readySaveBtn = readyRows[readyRows.length - 1]?.components.find((c) =>
      c.custom_id?.endsWith(':save')
    );
    expect(readySaveBtn?.disabled).toBe(false);
  });

  it('renders Repos & Branches, Pings & Style, and delete confirmation within 5 action rows and 100-char custom_ids', () => {
    const reposView = buildRuleBuilderMessage(
      makeSession({
        tab: 'repos',
        name: 'my-rule',
        accountLogin: 'JustJade2007',
        availableRepos: ['JustJade2007/Github-Notification-Bot', 'JustJade2007/Other']
      }),
      sampleAccounts
    );
    const styleView = buildRuleBuilderMessage(
      makeSession({ tab: 'style', mode: 'edit', ruleId: 1, name: 'my-rule', accountLogin: 'JustJade2007' }),
      sampleAccounts
    );
    const deleteView = buildRuleBuilderMessage(
      makeSession({ mode: 'edit', ruleId: 1, name: 'my-rule', confirmDelete: true }),
      sampleAccounts
    );

    for (const view of [reposView, styleView, deleteView]) {
      const rows = view.components as ActionRowLike[];
      expect(rows.length).toBeLessThanOrEqual(5);
      for (const row of rows) {
        for (const comp of row.components) {
          if (comp.custom_id) {
            expect(comp.custom_id.length).toBeLessThanOrEqual(100);
          }
        }
      }
    }
  });

  it('renders /credit response with creator GitHub, bot repo, and CC BY-NC 4.0 license links', async () => {
    const res = await creditCommand.execute(
      { id: '1', application_id: '2', type: 2, token: 'tok' },
      {} as CommandContext
    );
    const body = (await res.json()) as {
      type: number;
      data: {
        flags: number;
        embeds: Array<{ fields?: Array<{ value: string }> }>;
        components: Array<{ components: Array<{ label: string; url: string }> }>;
      };
    };

    expect(body.type).toBe(4);
    const serialized = JSON.stringify(body.data);
    expect(serialized).toContain('https://github.com/JustJade2007');
    expect(serialized).toContain('https://github.com/JustJade2007/Github-Notification-Bot');
    expect(serialized).toContain('https://creativecommons.org/licenses/by-nc/4.0/');
    expect(body.data.components[0]?.components.map((b) => b.url)).toEqual([
      'https://github.com/JustJade2007',
      'https://github.com/JustJade2007/Github-Notification-Bot',
      'https://creativecommons.org/licenses/by-nc/4.0/'
    ]);
  });

  it('renders /status with a Refresh button and handles refresh in place', async () => {
    const mockCtx = {
      db: {
        getMeta: async (key: string) =>
          key === 'last_poll_status' ? 'OK' : key === 'last_poll_cycle_at' ? '2026-12-10T23:45:00Z' : null,
        listTrackedAccounts: async () => [],
        getGuildConfig: async () => ({ deployBranch: 'beta-test' })
      },
      env: { DEPLOY_BRANCH: 'release' }
    } as unknown as CommandContext;

    const initial = await statusCommand.execute(
      { id: '1', application_id: '2', type: 2, token: 'tok', guild_id: '100' },
      mockCtx
    );
    const initialBody = (await initial.json()) as {
      type: number;
      data: {
        embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }>;
        components: Array<{ components: Array<{ custom_id: string; label: string }> }>;
      };
    };
    expect(initialBody.type).toBe(4);
    expect(
      initialBody.data.embeds[0]?.fields.find((f) => f.name === 'Server Branch')?.value
    ).toBe('`beta-test` (running `release`)');
    expect(initialBody.data.components[0]?.components[0]?.custom_id).toBe(STATUS_REFRESH_BUTTON_ID);
    expect(initialBody.data.components[0]?.components[0]?.label).toBe('Refresh');

    const refreshed = await handleStatusRefresh(
      { id: '2', application_id: '2', type: 3, token: 'tok', guild_id: '100' },
      mockCtx
    );
    const refreshedBody = (await refreshed.json()) as {
      type: number;
      data: {
        embeds: Array<{ title: string }>;
        components: Array<{ components: Array<{ custom_id: string }> }>;
      };
    };
    expect(refreshedBody.type).toBe(7);
    expect(refreshedBody.data.embeds[0]?.title).toBe('GitHub Notification Bot — Status');
    expect(refreshedBody.data.components[0]?.components[0]?.custom_id).toBe(STATUS_REFRESH_BUTTON_ID);
  });
});
