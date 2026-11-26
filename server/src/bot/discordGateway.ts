import { Client, Events, GatewayIntentBits, MessageFlags, Options, type AutocompleteInteraction, type ButtonInteraction, type ChatInputCommandInteraction, type Guild, type Message } from 'discord.js';
import { config } from '../config';
import { discordButtons } from './discordRest';
import { botStatus, dispatchButton, dispatchMessage, type BotHandlers } from './events';
import { translateError } from '../lib/i18nErrors';

/**
 * Discord Gateway：只用来「收」——按钮点击、频道消息。发消息一律走 REST（discordRest.ts）。
 *
 * 读消息内容需要 Message Content 特权 Intent（开发者后台 Bot → Privileged Gateway Intents 勾上）。
 * 没勾的话 Discord 会拒绝连接（4014），这里自动退回不带它的模式：抽奖、Ticket 照常用，
 * 但消息互通收不到 DC 的文字、Ticket 归档的聊天记录也只有 Bot 自己的消息。
 */

let client: Client | null = null;

function makeClient(withContent: boolean) {
  return new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, ...(withContent ? [GatewayIntentBits.MessageContent] : [])],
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

async function onButton(handlers: BotHandlers, interaction: ButtonInteraction) {
  // 3 秒内必须响应：先占位（只有点的人看得到），处理完再改。
  // 点的是 Bot 发给这个人的私密消息（ephemeral）上的按钮 → 原地替换那条消息，不再往下叠一条
  const inPrivate = interaction.message.flags.has(MessageFlags.Ephemeral);
  let deferring: Promise<unknown> | null = null;
  const timer = setTimeout(() => {
    deferring ??= (inPrivate ? interaction.deferUpdate() : interaction.deferReply({ ephemeral: true })).catch(() => undefined);
  }, 1500);
  try {
    const member = interaction.member;
    const roleIds = member ? (Array.isArray(member.roles) ? member.roles : [...member.roles.cache.keys()]) : [];
    await dispatchButton(handlers, {
      platform: 'discord',
      value: interaction.customId,
      userId: interaction.user.id,
      userName: (member && 'displayName' in member ? member.displayName : null) || interaction.user.globalName || interaction.user.username,
      avatarUrl: interaction.user.displayAvatarURL({ size: 128 }),
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      messageId: interaction.message.id,
      roleIds,
      reply: async (text, buttons) => {
        clearTimeout(timer);
        const payload = {
          content: text,
          components: buttons?.length ? discordButtons(buttons.map(b => ({ customId: b.value, url: b.url, label: b.label, style: b.danger ? 4 : b.secondary ? 2 : 1 }))) : [],
          allowedMentions: { parse: [] },
        };
        if (deferring) {
          await deferring;
          await interaction.editReply(payload as never);
        } else if (inPrivate) {
          deferring = Promise.resolve();
          await interaction.update(payload as never);
        } else {
          deferring = Promise.resolve();
          await interaction.reply({ ...payload, ephemeral: true } as never);
        }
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
        const payload = {
          content: text,
          components: buttons?.length ? discordButtons(buttons.map(b => ({ customId: b.value, url: b.url, label: b.label, style: b.danger ? 4 : b.secondary ? 2 : 1 }))) : [],
          allowedMentions: { parse: [] },
        };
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

export async function startDiscord(handlers: BotHandlers): Promise<void> {
  if (!config.discord.botToken) return;
  for (const withContent of [true, false]) {
    const c = makeClient(withContent);
    c.on(Events.InteractionCreate, interaction => {
      if (interaction.isButton()) void onButton(handlers, interaction).catch(error => console.error('[bot:discord] 按钮处理失败:', (error as Error).message));
      else if (interaction.isAutocomplete()) void onAutocomplete(handlers, interaction);
      else if (interaction.isChatInputCommand()) void onSlash(handlers, interaction).catch(error => console.error('[bot:discord] 斜杠命令处理失败:', (error as Error).message));
    });
    c.on(Events.MessageCreate, message => onMessage(handlers, message));
    c.on(Events.ClientReady, ready => {
      botStatus.discord = { connected: true, user: ready.user.tag, messageContent: withContent, error: withContent ? null : '没有 Message Content 权限：消息互通收不到 DC 文字', since: new Date() };
      console.log(`[bot:discord] 已连接：${ready.user.tag}${withContent ? '' : '（无 Message Content）'}`);
      for (const guild of ready.guilds.cache.values()) void registerSlash(handlers, guild);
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
      if (withContent && /disallowed intents/i.test(message)) {
        console.warn('[bot:discord] 没有开 Message Content 特权 Intent，改用不读消息内容的模式');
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
