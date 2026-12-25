import { ALL_EVENT_TYPES } from '../db/types.js';
import {
  ApplicationCommandOptionType as Opt,
  ChannelType,
  type APICommandDefinition
} from '../discord/types.js';

const BASE_COMMAND_DEFINITIONS: APICommandDefinition[] = [
  {
    name: 'setup',
    description: 'Quickly configure default notification channel and first GitHub account',
    options: [
      {
        type: Opt.CHANNEL,
        name: 'channel',
        description: 'Text channel to send notifications to',
        channel_types: [ChannelType.GUILD_TEXT]
      },
      {
        type: Opt.STRING,
        name: 'channel_id',
        description: 'Raw Discord channel ID (alternative to channel picker)'
      },
      {
        type: Opt.STRING,
        name: 'github_account',
        description: 'GitHub username or organization to track'
      },
      {
        type: Opt.INTEGER,
        name: 'poll_interval',
        description: 'Polling interval in seconds (120-3600)',
        min_value: 120,
        max_value: 3600
      }
    ]
  },
  {
    name: 'channel',
    description: 'Manage the default notification channel and webhook',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'set',
        description: 'Set the default notification channel (auto-creates a webhook)',
        options: [
          {
            type: Opt.CHANNEL,
            name: 'channel',
            description: 'Text channel',
            channel_types: [ChannelType.GUILD_TEXT]
          },
          {
            type: Opt.STRING,
            name: 'channel_id',
            description: 'Raw Discord channel ID'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'test',
        description: 'Send a test embed via the configured webhook'
      }
    ]
  },
  {
    name: 'account',
    description: 'Manage tracked GitHub accounts for this server',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'add',
        description: 'Add a GitHub user or organization to track',
        options: [
          {
            type: Opt.STRING,
            name: 'login',
            description: 'GitHub username or org name',
            required: true
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'remove',
        description: 'Stop tracking a GitHub account and delete its rules',
        options: [
          {
            type: Opt.STRING,
            name: 'login',
            description: 'GitHub username or org name',
            required: true,
            autocomplete: true
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'list',
        description: 'List all tracked GitHub accounts in this server'
      }
    ]
  },
  {
    name: 'rule',
    description: 'Create, edit, and view GitHub notification rules',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'create',
        description: 'Create a new notification rule',
        options: [
          {
            type: Opt.STRING,
            name: 'name',
            description: 'Unique name for this rule (omit args for interactive UI)'
          },
          {
            type: Opt.STRING,
            name: 'account',
            description: 'Tracked GitHub account (omit args for interactive UI)',
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'account_scope',
            description: "Track user's repos (incl. others' edits) or user's own edits (incl. others' repos)",
            choices: [
              { name: "User's repos (including others' edits)", value: 'repos' },
              { name: "User's edits (including others' repos)", value: 'activity' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'events',
            description: 'Events or "all" (omit args for interactive UI)'
          },
          {
            type: Opt.STRING,
            name: 'repo_mode',
            description: 'Repo filter (defaults to "include" if repos is set, otherwise "all")',
            choices: [
              { name: 'All repositories', value: 'all' },
              { name: 'Only listed repositories', value: 'include' },
              { name: 'All except listed repositories', value: 'exclude' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'repos',
            description: 'Comma-separated repo names (e.g. my-repo,owner/api)'
          },
          {
            type: Opt.STRING,
            name: 'branch_mode',
            description: 'Which branches to track (defaults to primary branch unless branch_filter is set)',
            choices: [
              { name: 'Primary/default branch only', value: 'default' },
              { name: 'All branches', value: 'all' },
              { name: 'Only listed branches', value: 'include' },
              { name: 'All except listed branches', value: 'exclude' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'branch_filter',
            description: 'Comma-separated branch patterns (e.g. main,beta-test,release/*)'
          },
          {
            type: Opt.BOOLEAN,
            name: 'include_prereleases',
            description: 'Include pre-releases for release events'
          },
          {
            type: Opt.ROLE,
            name: 'role',
            description: 'Role to ping when this rule triggers'
          },
          {
            type: Opt.STRING,
            name: 'extra_roles',
            description: 'Additional role IDs or @mentions'
          },
          {
            type: Opt.USER,
            name: 'user',
            description: 'User to ping when this rule triggers'
          },
          {
            type: Opt.STRING,
            name: 'extra_users',
            description: 'Additional users to ping (@mentions, IDs, or usernames, e.g. JustJade07)'
          },
          {
            type: Opt.INTEGER,
            name: 'ping_cooldown',
            description: 'Minutes between role/user pings (default 30, 0 = no cooldown)',
            min_value: 0,
            max_value: 1440
          },
          {
            type: Opt.STRING,
            name: 'message_template',
            description:
              'Custom message ({repo}, {account}, {event}, {branch}, {author}, {roles}, {users}, {pings}, {url})'
          },
          {
            type: Opt.STRING,
            name: 'color',
            description: 'Preset color name or hex code (e.g. cyan, red, #5865F2)',
            autocomplete: true
          },
          {
            type: Opt.CHANNEL,
            name: 'channel',
            description: 'Override channel for this rule',
            channel_types: [ChannelType.GUILD_TEXT]
          },
          {
            type: Opt.STRING,
            name: 'channel_id',
            description: 'Override raw channel ID for this rule'
          },
          {
            type: Opt.STRING,
            name: 'webhook_name',
            description: 'Custom webhook display name'
          },
          {
            type: Opt.BOOLEAN,
            name: 'show_previews',
            description: 'Show repo preview cards, screenshots, and thumbnails (default: true)'
          },
          {
            type: Opt.STRING,
            name: 'image_url',
            description: 'Optional custom HTTPS banner image URL for this rule'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'edit',
        description: 'Edit an existing notification rule',
        options: [
          {
            type: Opt.STRING,
            name: 'rule',
            description: 'Rule to edit (omit to pick from an interactive list)',
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'account_scope',
            description: "Track user's repos (incl. others' edits) or user's own edits (incl. others' repos)",
            choices: [
              { name: "User's repos (including others' edits)", value: 'repos' },
              { name: "User's edits (including others' repos)", value: 'activity' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'events',
            description: 'New comma-separated events or "all"'
          },
          {
            type: Opt.STRING,
            name: 'repo_mode',
            description: 'Repository filter mode',
            choices: [
              { name: 'All repositories', value: 'all' },
              { name: 'Only listed repositories', value: 'include' },
              { name: 'All except listed repositories', value: 'exclude' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'repos',
            description: 'Comma-separated repo names'
          },
          {
            type: Opt.STRING,
            name: 'branch_mode',
            description: 'Branch filter mode',
            choices: [
              { name: 'Primary/default branch only', value: 'default' },
              { name: 'All branches', value: 'all' },
              { name: 'Only listed branches', value: 'include' },
              { name: 'All except listed branches', value: 'exclude' }
            ]
          },
          {
            type: Opt.STRING,
            name: 'branch_filter',
            description: 'Comma-separated branch patterns (use "none" to clear)'
          },
          {
            type: Opt.BOOLEAN,
            name: 'include_prereleases',
            description: 'Include pre-releases'
          },
          {
            type: Opt.ROLE,
            name: 'role',
            description: 'Primary role to ping'
          },
          {
            type: Opt.STRING,
            name: 'extra_roles',
            description: 'Additional role IDs (use "none" to clear all)'
          },
          {
            type: Opt.USER,
            name: 'user',
            description: 'Primary user to ping'
          },
          {
            type: Opt.STRING,
            name: 'extra_users',
            description: 'Additional users to ping (@mentions, IDs, usernames, or "none" to clear)'
          },
          {
            type: Opt.INTEGER,
            name: 'ping_cooldown',
            description: 'Minutes between role/user pings (default 30, 0 = no cooldown)',
            min_value: 0,
            max_value: 1440
          },
          {
            type: Opt.STRING,
            name: 'message_template',
            description: 'Custom message template ("none" to clear)'
          },
          {
            type: Opt.STRING,
            name: 'color',
            description: 'Preset color name or hex code ("none" to reset)',
            autocomplete: true
          },
          {
            type: Opt.BOOLEAN,
            name: 'show_previews',
            description: 'Show repo preview cards, screenshots, and thumbnails'
          },
          {
            type: Opt.STRING,
            name: 'image_url',
            description: 'Custom HTTPS banner image URL ("none" to clear)'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'toggle',
        description: 'Enable or disable a notification rule',
        options: [
          {
            type: Opt.STRING,
            name: 'rule',
            description: 'Rule to toggle',
            required: true,
            autocomplete: true
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'delete',
        description: 'Delete a notification rule',
        options: [
          {
            type: Opt.STRING,
            name: 'rule',
            description: 'Rule to delete',
            required: true,
            autocomplete: true
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'list',
        description: 'View all notification rules configured in this server'
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'test',
        description: 'Simulate a GitHub event against a rule to verify filters and preview the embed',
        options: [
          {
            type: Opt.STRING,
            name: 'rule',
            description: 'Rule to test',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'event',
            description: 'Event type to simulate',
            required: true,
            choices: ALL_EVENT_TYPES.map((e) => ({ name: e, value: e }))
          },
          {
            type: Opt.STRING,
            name: 'repo',
            description: 'Repository name to simulate (e.g. Github-Notification-Bot)'
          },
          {
            type: Opt.STRING,
            name: 'branch',
            description: 'Branch name to simulate (e.g. beta-test, release, main)'
          },
          {
            type: Opt.BOOLEAN,
            name: 'prerelease',
            description: 'Simulate a pre-release (for release events)'
          },
          {
            type: Opt.BOOLEAN,
            name: 'send',
            description: 'Send the simulated embed to the rule channel via webhook (default: false)'
          }
        ]
      }
    ]
  },
  {
    name: 'snooze',
    description: 'Temporarily snooze notifications for a rule, repository, or user',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'rule',
        description: 'Snooze notifications for a specific rule',
        options: [
          {
            type: Opt.STRING,
            name: 'rule',
            description: 'Rule to snooze',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'duration',
            description: 'Duration (e.g. 15m, 1h, 2h30m, 1d, 7d)',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'mode',
            description: 'What to do with updates that happen while snoozed',
            required: true,
            choices: [
              { name: 'Queue & deliver all updates when snooze ends', value: 'queue' },
              { name: 'Ignore updates during snooze (never send)', value: 'ignore' }
            ]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'repo',
        description: 'Snooze notifications for a repository across the whole server',
        options: [
          {
            type: Opt.STRING,
            name: 'repo',
            description: 'Repository (owner/repo, repo name, or wildcard like owner/*)',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'duration',
            description: 'Duration (e.g. 15m, 1h, 2h30m, 1d, 7d)',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'mode',
            description: 'What to do with updates that happen while snoozed',
            required: true,
            choices: [
              { name: 'Queue & deliver all updates when snooze ends', value: 'queue' },
              { name: 'Ignore updates during snooze (never send)', value: 'ignore' }
            ]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'user',
        description: 'Snooze notifications for a GitHub user/org across the whole server',
        options: [
          {
            type: Opt.STRING,
            name: 'user',
            description: 'GitHub username or organization',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'duration',
            description: 'Duration (e.g. 15m, 1h, 2h30m, 1d, 7d)',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.STRING,
            name: 'mode',
            description: 'What to do with updates that happen while snoozed',
            required: true,
            choices: [
              { name: 'Queue & deliver all updates when snooze ends', value: 'queue' },
              { name: 'Ignore updates during snooze (never send)', value: 'ignore' }
            ]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'list',
        description: 'View active snoozes and queued update counts'
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'cancel',
        description: 'Cancel an active snooze early',
        options: [
          {
            type: Opt.STRING,
            name: 'snooze',
            description: 'Active snooze to cancel',
            required: true,
            autocomplete: true
          },
          {
            type: Opt.BOOLEAN,
            name: 'discard_queued',
            description: 'Discard any updates queued during this snooze instead of sending them now'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'clear',
        description: 'Clear all active snoozes in this server',
        options: [
          {
            type: Opt.BOOLEAN,
            name: 'discard_queued',
            description: 'Discard all queued updates instead of sending them now'
          }
        ]
      }
    ]
  },
  {
    name: 'config',
    description: 'Configure polling, Bot Admin role, and GitHub authentication',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'poll-interval',
        description: 'Set how often GitHub is polled for updates (120-3600 seconds)',
        options: [
          {
            type: Opt.INTEGER,
            name: 'seconds',
            description: 'Polling interval in seconds',
            required: true,
            min_value: 120,
            max_value: 3600
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'admin-role',
        description: 'Set or clear the custom Bot Admin role (Administrator only)',
        options: [
          {
            type: Opt.ROLE,
            name: 'role',
            description: 'Role to grant Bot Admin access (omit to clear)'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'dev-role',
        description: 'Set or clear the Developer role allowed to use /dev in this server (Admin only)',
        options: [
          {
            type: Opt.ROLE,
            name: 'role',
            description: 'Role allowed to use Developer Mode (/dev)'
          },
          {
            type: Opt.BOOLEAN,
            name: 'clear',
            description: 'Set true to clear the Developer role'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'github-token',
        description: 'Securely set or clear a server-specific GitHub PAT (Administrator only)',
        options: [
          {
            type: Opt.BOOLEAN,
            name: 'clear',
            description: 'Set true to remove the stored GitHub PAT'
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'branch',
        description: 'Choose which deployed bot branch this server runs (Administrator only)',
        options: [
          {
            type: Opt.STRING,
            name: 'branch',
            description: 'Branch to run (default: release; omit to view available branches)',
            autocomplete: true
          }
        ]
      }
    ]
  },
  {
    name: 'settings',
    description: 'View current notification settings (secrets & webhook URLs are hidden)'
  },
  {
    name: 'history',
    description: 'View past notifications sent or past configuration edits',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'notifications',
        description: 'Show past GitHub notifications sent to this server',
        options: [
          {
            type: Opt.INTEGER,
            name: 'page',
            description: 'Page number (default 1)',
            min_value: 1
          },
          {
            type: Opt.STRING,
            name: 'repo',
            description: 'Filter by repository name'
          },
          {
            type: Opt.STRING,
            name: 'event',
            description: 'Filter by event type',
            choices: ALL_EVENT_TYPES.map((e) => ({ name: e, value: e }))
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'changes',
        description: 'Show audit log of admin setting and rule changes',
        options: [
          {
            type: Opt.INTEGER,
            name: 'page',
            description: 'Page number (default 1)',
            min_value: 1
          }
        ]
      }
    ]
  },
  {
    name: 'status',
    description: 'Check bot version, last poll cycle, and GitHub API rate limit'
  },
  {
    name: 'about',
    description: 'View the full bot profile, live global stats, banner, and GitHub links'
  },
  {
    name: 'help',
    description: 'View commands, event types, visible repos, templates, colors, and permissions',
    options: [
      {
        type: Opt.STRING,
        name: 'topic',
        description: 'Choose a help topic',
        choices: [
          { name: 'Overview & Commands', value: 'overview' },
          { name: 'Event Types & Filters', value: 'events' },
          { name: 'Visible Repositories', value: 'repos' },
          { name: 'Message Templates & Placeholders', value: 'templates' },
          { name: 'Preset Embed Colors', value: 'colors' },
          { name: 'Permissions & Security', value: 'permissions' }
        ]
      }
    ]
  },
  {
    name: 'poll',
    description: 'Manually trigger an immediate GitHub poll cycle (Admin only)'
  },
  {
    name: 'feedback',
    description: 'Submit a bug report, feature request, or feedback on GitHub'
  },
  {
    name: 'report',
    description: 'Report a bug or issue with the bot on GitHub',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'issue',
        description: 'Open the GitHub Issues page to report a bug'
      }
    ]
  },
  {
    name: 'credit',
    description: 'View bot creator credits, GitHub repository link, and license'
  },
  {
    name: 'changelog',
    description: 'View recent bot updates from CHANGELOG.md',
    options: [
      {
        type: Opt.STRING,
        name: 'version',
        description: 'Specific version to view (e.g. 0.2.32), or omit for latest'
      }
    ]
  },
  {
    name: 'dev',
    description: 'Developer Mode: dashboard, todo lists, milestones, reminders, and personal alerts',
    options: [
      {
        type: Opt.SUB_COMMAND,
        name: 'setup',
        description: 'Enable Developer Mode and configure your personal GitHub PAT and channel',
        options: [
          {
            type: Opt.CHANNEL,
            name: 'channel',
            description: 'Optional server channel for your developer notifications',
            channel_types: [ChannelType.GUILD_TEXT]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'dashboard',
        description: 'Open your Developer Dashboard (tasks, PRs & issues, repos, milestones)',
        options: [
          {
            type: Opt.STRING,
            name: 'tab',
            description: 'Dashboard tab to open',
            choices: [
              { name: 'Pending Tasks', value: 'tasks' },
              { name: 'PRs & Issues', value: 'prs_issues' },
              { name: 'Repos', value: 'repos' },
              { name: 'Milestones', value: 'milestones' }
            ]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'todo',
        description: 'Manage your repository & general todo lists and stages',
        options: [
          {
            type: Opt.STRING,
            name: 'action',
            description: 'Open the interactive Todo Manager',
            choices: [{ name: 'Open Manager', value: 'open' }]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'reminder',
        description: 'Create and manage due-date and standalone reminders',
        options: [
          {
            type: Opt.STRING,
            name: 'action',
            description: 'Open the interactive Reminder Manager',
            choices: [{ name: 'Open Manager', value: 'open' }]
          }
        ]
      },
      {
        type: Opt.SUB_COMMAND,
        name: 'settings',
        description: 'Configure Developer Mode notifications, timezone, channels, and pings',
        options: [
          {
            type: Opt.STRING,
            name: 'action',
            description: 'Open Developer Settings',
            choices: [{ name: 'Open Settings', value: 'open' }]
          }
        ]
      }
    ]
  }
];

export const COMMAND_DEFINITIONS: APICommandDefinition[] = BASE_COMMAND_DEFINITIONS.map(
  (cmd) => ({
    ...cmd,
    contexts: cmd.contexts ?? [0, 1]
  })
);
