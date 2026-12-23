export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5
} as const;

export const InteractionResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  MODAL: 9
} as const;

export const ComponentType = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_INPUT: 4,
  USER_SELECT: 5,
  ROLE_SELECT: 6,
  MENTIONABLE_SELECT: 7,
  CHANNEL_SELECT: 8
} as const;

export const ButtonStyle = {
  PRIMARY: 1,
  SECONDARY: 2,
  SUCCESS: 3,
  DANGER: 4,
  LINK: 5
} as const;

export const MessageFlags = {
  EPHEMERAL: 1 << 6
} as const;

export const ApplicationCommandOptionType = {
  SUB_COMMAND: 1,
  SUB_COMMAND_GROUP: 2,
  STRING: 3,
  INTEGER: 4,
  BOOLEAN: 5,
  USER: 6,
  CHANNEL: 7,
  ROLE: 8
} as const;

export const ChannelType = {
  GUILD_TEXT: 0
} as const;

export interface APIEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface APIEmbed {
  title?: string;
  description?: string;
  url?: string;
  timestamp?: string;
  color?: number;
  footer?: { text: string; icon_url?: string };
  author?: { name: string; url?: string; icon_url?: string };
  image?: { url: string };
  thumbnail?: { url: string };
  fields?: APIEmbedField[];
}

export interface APIGuildMember {
  user?: {
    id: string;
    username: string;
    discriminator?: string;
    global_name?: string | null;
  };
  roles: string[];
  permissions?: string;
}

export interface APIInteractionOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: APIInteractionOption[];
  focused?: boolean;
}

export interface APIInteraction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  channel_id?: string;
  member?: APIGuildMember;
  user?: {
    id: string;
    username: string;
    discriminator?: string;
    global_name?: string | null;
  };
  data?: {
    id?: string;
    name?: string;
    custom_id?: string;
    component_type?: number;
    values?: string[];
    resolved?: {
      users?: Record<string, { id: string; username?: string }>;
      roles?: Record<string, { id: string; name?: string }>;
    };
    options?: APIInteractionOption[];
    components?: Array<{
      type: number;
      components: Array<{
        type: number;
        custom_id: string;
        value?: string;
      }>;
    }>;
  };
}

export interface APICommandOptionDefinition {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  autocomplete?: boolean;
  min_value?: number;
  max_value?: number;
  channel_types?: number[];
  choices?: Array<{ name: string; value: string | number }>;
  options?: APICommandOptionDefinition[];
}

export interface APICommandDefinition {
  name: string;
  description: string;
  contexts?: number[];
  integration_types?: number[];
  options?: APICommandOptionDefinition[];
}
