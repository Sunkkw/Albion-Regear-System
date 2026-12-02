import { Client, Events, GatewayIntentBits, MessageFlags, Options, type AutocompleteInteraction, type ButtonInteraction, type ChatInputCommandInteraction, type Guild, type Message, type ModalSubmitInteraction, type StringSelectMenuInteraction } from 'discord.js';
import { config } from '../config';
import { discordButtons } from './discordRest';
import { botStatus, dispatchButton, dispatchMessage, type BotHandlers, type ModalSpec, type ReplyButton, type ReplySelect } from './events';
import { translateError } from '../lib/i18nErrors';

/**
 * Discord Gateway：只用来「收」——按钮点击、频道消息。发消息一律走 REST（discordRest.ts）。
 *
 * 读消息内容需要 Message Content 特权 Intent（开发者后台 Bot → Privileged Gateway Intents 勾上）。
 * 没勾的话 Discord 会拒绝连接（4014），这里自动退回不带它的模式：抽奖、Ticket 照常用，
 * 但消息互通收不到 DC 的文字、Ticket 归档的聊天记录也只有 Bot 自己的消息。
 *
 * 成员身份组实时变化（进服 / 退服 / 加减身份组）需要 Server Members 特权 Intent，同样没勾就退回不带它的模式
 * （只是不能秒级刷新权限，6 小时的身份组同步照常）。语音进出（GuildVoiceStates）不是特权 Intent。
 */

let client: Client | null = null;

interface IntentMode {
  content: boolean;
  members: boolean;
}

const MODES: IntentMode[] = [
  { content: true, members: true },
  { content: true, members: false },
  { content: false, members: false },
];

function makeClient(mode: IntentMode) {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildVoiceStates,
      ...(mode.content ? [GatewayIntentBits.MessageContent] : []),
      ...(mode.members ? [GatewayIntentBits.GuildMembers] : []),
    ],
    // 不缓存消息 / 在线状态 / 成员（省内存；需要的东西事件里都带了）
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      MessageManager: 0,
      PresenceManager: 0,
      ReactionManager: 0,
      GuildMemberManager: { maxSize: 50, keepOverLimit: member => member.id === member.client.user.id },
      UserManager: { maxSize: 200, keepOverLimit: user => user.id === user.client.user.id },
    }),
  });
}

function componentRows(buttons?: ReplyButton[], select?: ReplySelect) {
  const rows: unknown[] = buttons?.length ? discordButtons(buttons.map(b => ({ customId: b.value, url: b.url, label: b.label, style: b.danger ? 4 : b.secondary ? 2 : 1 }))) : [];
  if (select?.options.length) {
    rows.push({
      type: 1,
      components: [
        {
          type: 3,
          custom_id: select.customId,
          placeholder: select.placeholder.slice(0, 150),
          options: select.options.slice(0, 25).map(o => ({ label: o.label.slice(0, 100), value: o.value.slice(0, 100), ...(o.description ? { description: o.description.slice(0, 100) } : {}) })),
        },
      ],
    });
  }
  return rows.slice(0, 5);
}

function modalJson(modal: ModalSpec) {
  return {
    custom_id: modal.customId,
    title: modal.title.slice(0, 45),
    components: modal.inputs.slice(0, 5).map(input => ({
      type: 1,
      components: [
        {
          type: 4,
          custom_id: input.id,
          label: input.label.slice(0, 45),
          style: input.paragraph ? 2 : 1,
          required: input.required !== false,
          ...(input.maxLength ? { max_length: input.maxLength } : {}),
          ...(input.placeholder ? { placeholder: input.placeholder.slice(0, 100) } : {}),
          ...(input.value ? { value: input.value.slice(0, input.maxLength ?? 4000) } : {}),
        },
      ],
    })),
  };
}

type ComponentInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

async function onComponent(handlers: BotHandlers, interaction: ComponentInteraction) {
  // 3 秒内必须响应：先占位（只有点的人看得到），处理完再改。
  // 点的是 Bot 发给这个人的私密消息（ephemeral）上的按钮 → 原地替换那条消息，不再往下叠一条
  const isModal = interaction.isModalSubmit();
  const inPrivate = !isModal && interaction.message.flags.has(MessageFlags.Ephemeral);
  let deferring: Promise<unknown> | null = null;
  const timer = setTimeout(() => {
    deferring ??= (inPrivate ? (interaction as ButtonInteraction).deferUpdate() : interaction.deferReply({ ephemeral: true })).catch(() => undefined);
  }, 1500);
  try {
    const member = interaction.member;
    const roleIds = member ? (Array.isArray(member.roles) ? member.roles : [...member.roles.cache.keys()]) : [];
    const fields: Record<string, string> | undefined = isModal ? Object.fromEntries(interaction.fields.fields.map(f => [f.customId, 'value' in f ? String(f.value ?? '') : ''])) : undefined;
    await dispatchButton(handlers, {
      platform: 'discord',
      value: interaction.customId,
      userId: interaction.user.id,
      userName: (member && 'displayName' in member ? member.displayName : null) || interaction.user.globalName || interaction.user.username,
      avatarUrl: interaction.user.displayAvatarURL({ size: 128 }),
      guildId: interaction.guildId,
      channelId: interaction.channelId ?? '',
      messageId: interaction.message?.id ?? '',
      roleIds,
      values: interaction.isStringSelectMenu() ? interaction.values : undefined,
      fields,
      reply: async (text, buttons, select) => {
        clearTimeout(timer);
        const payload = { content: text, components: componentRows(buttons, select), allowedMentions: { parse: [] } };
        if (deferring) {
          await deferring;
          await interaction.editReply(payload as never);
        } else if (inPrivate) {
          deferring = Promise.resolve();
          await (interaction as ButtonInteraction).update(payload as never);
        } else {
          deferring = Promise.resolve();
          await interaction.reply({ ...payload, ephemeral: true } as never);
        }
      },
      openModal: isModal
        ? undefined
        : async modal => {
            clearTimeout(timer);
            if (deferring) throw new Error('来不及弹出表单，请再点一次');
            deferring = Promise.resolve();
            await (interaction as ButtonInteraction).showModal(modalJson(modal) as never);
          },
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 把斜杠命令注册到这个服务器（服务器命令马上生效；全局命令要等最多一小时） */
async function registerSlash(handlers: BotHandlers, guild: Guild) {
  const defs = Object.values(handlers.slash ?? {}).map(c => c.definition);
  if (!defs.length) return;
  try {
    await guild.commands.set(defs as never);
  } catch (error) {
    // 机器人进服务器时没给 applications.commands 权限：斜杠命令用不了，文字命令照常
    console.warn(`[bot:discord] 注册斜杠命令失败（${guild.name}）:`, (error as Error).message);
  }
}

async function onAutocomplete(handlers: BotHandlers, interaction: AutocompleteInteraction) {
  const command = handlers.slash?.[interaction.commandName];
  const focused = interaction.options.getFocused(true);
  const choices = command?.autocomplete ? await command.autocomplete(focused.name, String(focused.value ?? ''), { userId: interaction.user.id, guildId: interaction.guildId }).catch(() => []) : [];
  await interaction.respond(choices.slice(0, 25).map(c => ({ name: c.name.slice(0, 100), value: c.value.slice(0, 100) }))).catch(() => undefined);
}

async function onSlash(handlers: BotHandlers, interaction: ChatInputCommandInteraction) {
  const command = handlers.slash?.[interaction.commandName];
  if (!command) return;
  const options: Record<string, string | number | boolean | undefined> = {};
  for (const o of interaction.options.data) options[o.name] = o.value as string | number | boolean | undefined;
  try {
    await command.run({
      userId: interaction.user.id,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      options,
      reply: async (text, pub, buttons) => {
        const payload = { content: text, components: componentRows(buttons), allowedMentions: { parse: [] } };
        if (interaction.replied || interaction.deferred) await interaction.followUp({ ...payload, ephemeral: !pub } as never);
        else await interaction.reply({ ...payload, ephemeral: !pub } as never);
      },
    });
  } catch (error) {
    const text = `❌ ${translateError((error as Error).message || '出错了，稍后再试', 'zh')}`;
    if (interaction.replied || interaction.deferred) await interaction.followUp({ content: text, ephemeral: true }).catch(() => undefined);
    else await interaction.reply({ content: text, ephemeral: true }).catch(() => undefined);
  }
}

function onMessage(handlers: BotHandlers, message: Message) {
  if (!message.guildId || message.author.bot || message.webhookId || message.system) return;
  void dispatchMessage(handlers, {
    platform: 'discord',
    guildId: message.guildId,
    channelId: message.channelId,
    messageId: message.id,
    authorId: message.author.id,
    authorName: message.member?.displayName || message.author.globalName || message.author.username,
    avatarUrl: message.author.displayAvatarURL({ size: 128 }),
    // cleanContent：<@id> → @名字，<#id> → #频道；自定义表情 <:name:id> → :name:
    text: message.cleanContent.replace(/<a?:(\w+):\d+>/g, ':$1:'),
    attachments: [...message.attachments.values()].map(a => ({ url: a.url, name: a.name, contentType: a.contentType, size: a.size })),
  });
}

/** 原始 Gateway 事件：成员变化 / 语音进出（不依赖 discord.js 的成员缓存，没缓存过的人也能收到） */
function onRaw(handlers: BotHandlers, c: Client, packet: { t?: string | null; d?: Record<string, unknown> }) {
  const d = packet.d ?? {};
  if (packet.t === 'GUILD_MEMBER_UPDATE' || packet.t === 'GUILD_MEMBER_ADD' || packet.t === 'GUILD_MEMBER_REMOVE') {
    const userId = String((d.user as { id?: string } | undefined)?.id ?? '');
    if (userId && d.guild_id && handlers.memberChanged) void handlers.memberChanged(String(d.guild_id), userId).catch(error => console.warn('[bot:discord] 成员变化处理失败:', (error as Error).message));
  } else if (packet.t === 'VOICE_STATE_UPDATE' && d.guild_id && d.user_id && handlers.voiceState) {
    const channelId = d.channel_id ? String(d.channel_id) : null;
    const channel = channelId ? c.channels.cache.get(channelId) : null;
    void handlers
      .voiceState({ guildId: String(d.guild_id), userId: String(d.user_id), channelId, channelName: channel && 'name' in channel ? String(channel.name ?? '') : '', at: new Date() })
      .catch(error => console.warn('[bot:discord] 语音记录失败:', (error as Error).message));
  }
}

export async function startDiscord(handlers: BotHandlers): Promise<void> {
  if (!config.discord.botToken) return;
  for (const mode of MODES) {
    const c = makeClient(mode);
    c.on(Events.InteractionCreate, interaction => {
      if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) void onComponent(handlers, interaction).catch(error => console.error('[bot:discord] 按钮处理失败:', (error as Error).message));
      else if (interaction.isAutocomplete()) void onAutocomplete(handlers, interaction);
      else if (interaction.isChatInputCommand()) void onSlash(handlers, interaction).catch(error => console.error('[bot:discord] 斜杠命令处理失败:', (error as Error).message));
    });
    c.on(Events.MessageCreate, message => onMessage(handlers, message));
    c.on(Events.Raw, packet => onRaw(handlers, c, packet as { t?: string; d?: Record<string, unknown> }));
    c.on(Events.ClientReady, ready => {
      const missing = [!mode.content && '没有 Message Content 权限：消息互通收不到 DC 文字', !mode.members && '没有 Server Members 权限：DC 身份组变化要等定时同步'].filter(Boolean).join('；');
      botStatus.discord = { connected: true, user: ready.user.tag, messageContent: mode.content, members: mode.members, error: missing || null, since: new Date() };
      console.log(`[bot:discord] 已连接：${ready.user.tag}${missing ? `（${missing}）` : ''}`);
      for (const guild of ready.guilds.cache.values()) {
        void registerSlash(handlers, guild);
        // 重启后补一次现在谁在语音里（之前没关掉的记录由语音服务收尾）
        if (handlers.voiceState) {
          for (const state of guild.voiceStates.cache.values()) {
            if (!state.channelId) continue;
            void handlers.voiceState({ guildId: guild.id, userId: state.id, channelId: state.channelId, channelName: state.channel?.name ?? '', at: new Date() }).catch(() => undefined);
          }
        }
      }
    });
    c.on(Events.GuildCreate, guild => void registerSlash(handlers, guild));
    c.on(Events.ShardDisconnect, () => (botStatus.discord.connected = false));
    c.on(Events.ShardResume, () => (botStatus.discord.connected = true));
    c.on(Events.Error, error => (botStatus.discord.error = error.message));
    try {
      await c.login(config.discord.botToken);
      client = c;
      return;
    } catch (error) {
      await c.destroy().catch(() => undefined);
      const message = (error as Error).message;
      if (mode !== MODES.at(-1) && /disallowed intents/i.test(message)) {
        console.warn(`[bot:discord] 有特权 Intent 没开（${mode.members ? 'Server Members' : 'Message Content'}），换一种模式重连`);
        continue;
      }
      botStatus.discord = { ...botStatus.discord, connected: false, error: message };
      console.error('[bot:discord] 连接失败:', message);
      return;
    }
  }
}

export async function stopDiscord() {
  await client?.destroy().catch(() => undefined);
  client = null;
}

/**
 * 现在某个语音频道里有谁（读 discord.js 的语音状态缓存，GuildVoiceStates 不是特权 Intent）。
 * 机器人没连上 / 没开时返回 null（调用方显示「机器人没连上，看不到语音里的人」）。
 */
export function discordVoiceMembers(guildId: string, channelId: string): Array<{ userId: string; name: string | null }> | null {
  if (!client?.isReady()) return null;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;
  return [...guild.voiceStates.cache.values()]
    .filter(state => state.channelId === channelId)
    .map(state => ({ userId: state.id, name: state.member?.displayName ?? null }));
}

/** 语音频道的名字（缓存里有就给） */
export function discordChannelName(channelId: string): string | null {
  const channel = client?.channels.cache.get(channelId);
  return channel && 'name' in channel ? String(channel.name ?? '') || null : null;
}

/** 服务器里所有语音频道现在有谁（带频道名）；机器人没连上 / 不在这个服务器返回 null */
export function discordGuildVoice(guildId: string): Array<{ userId: string; name: string | null; channelId: string; channelName: string | null }> | null {
  if (!client?.isReady()) return null;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;
  return [...guild.voiceStates.cache.values()]
    .filter(state => state.channelId && !state.member?.user.bot)
    .map(state => ({ userId: state.id, name: state.member?.displayName ?? null, channelId: state.channelId!, channelName: state.channel?.name ?? null }));
}

/** 服务器的语音频道（含舞台频道）和现在各有几个人；机器人没连上返回 null */
export function discordVoiceChannelList(guildId: string): Array<{ id: string; name: string; count: number }> | null {
  if (!client?.isReady()) return null;
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;
  const counts = new Map<string, number>();
  for (const state of guild.voiceStates.cache.values()) if (state.channelId && !state.member?.user.bot) counts.set(state.channelId, (counts.get(state.channelId) ?? 0) + 1);
  return [...guild.channels.cache.values()]
    .filter(channel => channel.isVoiceBased())
    .sort((a, b) => ('rawPosition' in a ? a.rawPosition : 0) - ('rawPosition' in b ? b.rawPosition : 0))
    .map(channel => ({ id: channel.id, name: channel.name, count: counts.get(channel.id) ?? 0 }));
}
