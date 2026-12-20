require("dotenv").config();

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  ModalBuilder,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require("discord.js");
const { randomUUID } = require("node:crypto");

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.CLIENT_ID;
if (!token || !clientId) {
  throw new Error("يجب تعيين DISCORD_TOKEN و CLIENT_ID في ملف البيئة.");
}

const configuredChannelIds = (process.env.BC_CHANNEL_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
const SUPER_OWNER_IDS = ["1302217360199122974"];
const adminIds = new Set([
  ...SUPER_OWNER_IDS,
  ...(process.env.ADMIN_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean),
]);
const delayMs = Math.max(
  1000,
  Math.min(5000, Number.parseInt(process.env.BC_DELAY_MS || "2000", 10) || 2000),
);

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const panels = new Map();
const jobs = new Map();

const command = new SlashCommandBuilder()
  .setName("broadcast")
  .setDescription("إنشاء إعلان في قنوات الإعلانات المعتمدة");

function isAuthorized(interaction) {
  return (
    interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator) ||
    adminIds.has(interaction.user.id)
  );
}

function makePanelComponents(panel) {
  const channelOptions = panel.availableChannels.slice(0, 25).map((channel) => ({
    label: `#${channel.name}`.slice(0, 100),
    value: channel.id,
    default: panel.channelIds.includes(channel.id),
  }));
  const channelSelect = new StringSelectMenuBuilder()
    .setCustomId(`bc:channels:${panel.id}`)
    .setPlaceholder("اختر قناة أو أكثر")
    .setMinValues(1)
    .setMaxValues(Math.max(1, channelOptions.length))
    .addOptions(channelOptions);
  const formatSelect = new StringSelectMenuBuilder()
    .setCustomId(`bc:format:${panel.id}`)
    .setPlaceholder("تنسيق الإعلان")
    .addOptions(
      { label: "نص عادي", value: "text", default: panel.format === "text" },
      { label: "Embed", value: "embed", default: panel.format === "embed" },
    );
  const actionButtons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`bc:write:${panel.id}`)
      .setLabel("كتابة / تعديل")
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`bc:preview:${panel.id}`)
      .setLabel("معاينة")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!panel.content),
    new ButtonBuilder()
      .setCustomId(`bc:confirm:${panel.id}`)
      .setLabel("إرسال")
      .setStyle(ButtonStyle.Success)
      .setDisabled(!panel.content || panel.channelIds.length === 0 || !panel.previewed),
    new ButtonBuilder()
      .setCustomId(`bc:cancel:${panel.id}`)
      .setLabel("إلغاء")
      .setStyle(ButtonStyle.Danger),
  );

  return [
    new ActionRowBuilder().addComponents(channelSelect),
    new ActionRowBuilder().addComponents(formatSelect),
    actionButtons,
  ];
}

function renderContent(content, guild) {
  return content.replaceAll("{server}", guild.name);
}

function makeAnnouncement(panel, guild) {
  const content = renderContent(panel.content, guild);
  if (panel.format === "text") {
    return {
      content: panel.imageUrl ? `${content}\n${panel.imageUrl}` : content,
      allowedMentions: { parse: [] },
    };
  }

  const embed = new EmbedBuilder().setDescription(content).setColor(0x5865f2);
  if (panel.title) embed.setTitle(panel.title);
  if (panel.imageUrl) embed.setImage(panel.imageUrl);
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

function makeJobComponents(job) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`bcjob:pause:${job.id}`)
        .setLabel("إيقاف مؤقت")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(job.paused || job.cancelled || job.finished),
      new ButtonBuilder()
        .setCustomId(`bcjob:resume:${job.id}`)
        .setLabel("استئناف")
        .setStyle(ButtonStyle.Success)
        .setDisabled(!job.paused || job.cancelled || job.finished),
      new ButtonBuilder()
        .setCustomId(`bcjob:cancel:${job.id}`)
        .setLabel("إلغاء الإرسال")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(job.cancelled || job.finished),
    ),
  ];
}

function jobSummary(job) {
  const remaining = job.targets.length - job.sent - job.failed;
  const status = job.cancelled ? "تم الإلغاء" : job.paused ? "متوقف مؤقتًا" : "جارٍ الإرسال";
  return [
    `**الحالة:** ${status}`,
    `**تم الإرسال:** ${job.sent}`,
    `**فشل:** ${job.failed}`,
    `**المتبقي:** ${remaining}`,
  ].join("\n");
}

async function updateJobMessage(job) {
  try {
    await job.interaction.editReply({
      content: jobSummary(job),
      components: makeJobComponents(job),
    });
  } catch (error) {
    console.error("تعذر تحديث حالة مهمة الإعلان:", error);
  }
}

async function runJob(job) {
  for (const channelId of job.targets) {
    if (job.cancelled) break;
    if (job.paused) {
      await new Promise((resolve) => {
        job.resume = resolve;
      });
      job.resume = null;
    }
    if (job.cancelled) break;

    try {
      const channel = await job.guild.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !channel.send) {
        throw new Error(`القناة ${channelId} لم تعد قناة نصية متاحة.`);
      }
      await channel.send(job.payload);
      job.sent += 1;
    } catch (error) {
      job.failed += 1;
      console.error(`فشل إرسال الإعلان إلى القناة ${channelId}:`, error);
    }

    await updateJobMessage(job);
    if (!job.cancelled && job.sent + job.failed < job.targets.length) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  job.finished = true;
  const finalStatus = job.cancelled ? "أُلغيت المهمة" : "اكتملت المهمة";
  try {
    await job.interaction.editReply({
      content: `**${finalStatus}**\n${jobSummary(job)}`,
      components: [],
    });
  } catch (error) {
    console.error("تعذر إرسال التقرير النهائي لمهمة الإعلان:", error);
  }
}

async function handlePanelInteraction(interaction, panelId, action) {
  const panel = panels.get(panelId);
  if (!panel || panel.ownerId !== interaction.user.id) {
    await interaction.reply({ content: "هذه اللوحة غير متاحة لك أو انتهت صلاحيتها.", ephemeral: true });
    return;
  }

  if (action === "channels") {
    panel.channelIds = interaction.values;
    panel.previewed = false;
    await interaction.update({
      content: "اختر القنوات والتنسيق، ثم اكتب الإعلان وعاينه قبل الإرسال.",
      components: makePanelComponents(panel),
    });
    return;
  }
  if (action === "format") {
    panel.format = interaction.values[0];
    panel.previewed = false;
    await interaction.update({
      content: "اختر القنوات والتنسيق، ثم اكتب الإعلان وعاينه قبل الإرسال.",
      components: makePanelComponents(panel),
    });
    return;
  }
  if (action === "write") {
    const modal = new ModalBuilder()
      .setCustomId(`bcmodal:${panel.id}`)
      .setTitle("كتابة الإعلان");
    const message = new TextInputBuilder()
      .setCustomId("content")
      .setLabel("نص الإعلان (يمكن استخدام {server})")
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(2000)
      .setRequired(true)
      .setValue(panel.content || "");
    const title = new TextInputBuilder()
      .setCustomId("title")
      .setLabel("عنوان Embed (اختياري)")
      .setStyle(TextInputStyle.Short)
      .setMaxLength(256)
      .setRequired(false)
      .setValue(panel.title || "");
    const image = new TextInputBuilder()
      .setCustomId("image")
      .setLabel("رابط صورة HTTPS (اختياري)")
      .setStyle(TextInputStyle.Short)
      .setMaxLength(1000)
      .setRequired(false)
      .setValue(panel.imageUrl || "");
    modal.addComponents(
      new ActionRowBuilder().addComponents(message),
      new ActionRowBuilder().addComponents(title),
      new ActionRowBuilder().addComponents(image),
    );
    await interaction.showModal(modal);
    return;
  }
  if (action === "preview") {
    if (!panel.content) {
      await interaction.reply({ content: "اكتب الإعلان أولًا.", ephemeral: true });
      return;
    }
    panel.previewed = true;
    const announcement = makeAnnouncement(panel, interaction.guild);
    await interaction.update({
      ...announcement,
      content: announcement.content
        ? announcement.content
        : `**معاينة الإعلان** — القنوات: ${panel.channelIds.length}`,
      components: makePanelComponents(panel),
    });
    return;
  }
  if (action === "cancel") {
    panels.delete(panel.id);
    await interaction.update({ content: "تم إلغاء لوحة الإعلان.", components: [] });
    return;
  }
  if (action === "confirm") {
    if (!isAuthorized(interaction)) {
      await interaction.reply({ content: "ليس لديك صلاحية تنفيذ هذا الإرسال.", ephemeral: true });
      return;
    }
    if (!panel.content || panel.channelIds.length === 0 || !panel.previewed) {
      await interaction.reply({
        content: "أضف نصًا، اختر قناة واحدة على الأقل، ثم اعرض المعاينة قبل الإرسال.",
        ephemeral: true,
      });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    panels.delete(panel.id);
    const job = {
      id: randomUUID().slice(0, 8),
      ownerId: interaction.user.id,
      guild: interaction.guild,
      interaction,
      targets: [...panel.channelIds],
      payload: makeAnnouncement(panel, interaction.guild),
      sent: 0,
      failed: 0,
      paused: false,
      cancelled: false,
      finished: false,
      resume: null,
    };
    jobs.set(job.id, job);
    await updateJobMessage(job);
    void runJob(job).finally(() => jobs.delete(job.id));
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand() && interaction.commandName === "broadcast") {
      if (!isAuthorized(interaction)) {
        await interaction.reply({ content: "هذا الأمر مخصص للمشرفين.", ephemeral: true });
        return;
      }
      if (!configuredChannelIds.length) {
        await interaction.reply({
          content: "لم يتم إعداد قنوات الإعلان. أضف IDs إلى BC_CHANNEL_IDS في ملف البيئة.",
          ephemeral: true,
        });
        return;
      }

      const availableChannels = (
        await Promise.all(
          configuredChannelIds.map((id) => interaction.guild.channels.fetch(id).catch(() => null)),
        )
      ).filter(
        (channel) =>
          channel &&
          [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) &&
          channel.permissionsFor(client.user)?.has(PermissionsBitField.Flags.SendMessages),
      );
      if (!availableChannels.length) {
        await interaction.reply({
          content: "لا توجد قنوات معتمدة قابلة للإرسال. تحقق من IDs وصلاحيات البوت.",
          ephemeral: true,
        });
        return;
      }

      const panel = {
        id: randomUUID().slice(0, 8),
        ownerId: interaction.user.id,
        availableChannels,
        channelIds: [],
        format: "embed",
        content: "",
        title: "",
        imageUrl: "",
        previewed: false,
      };
      panels.set(panel.id, panel);
      await interaction.reply({
        content:
          "اختر قناة أو أكثر، اكتب الإعلان ثم استخدم المعاينة. النشر يتم في القنوات المعتمدة فقط دون منشن جماعي.",
        components: makePanelComponents(panel),
        ephemeral: true,
      });
      return;
    }

    if (interaction.isStringSelectMenu() || interaction.isButton()) {
      const [scope, action, id] = interaction.customId.split(":");
      if (scope === "bc") {
        await handlePanelInteraction(interaction, id, action);
        return;
      }
      if (scope === "bcjob") {
        const job = jobs.get(id);
        if (!job || job.ownerId !== interaction.user.id || !isAuthorized(interaction)) {
          await interaction.reply({ content: "لا يمكنك التحكم بهذه المهمة.", ephemeral: true });
          return;
        }
        if (action === "pause" && !job.finished && !job.cancelled) job.paused = true;
        if (action === "resume" && job.paused && !job.finished && !job.cancelled) {
          job.paused = false;
          job.resume?.();
        }
        if (action === "cancel" && !job.finished) {
          job.cancelled = true;
          job.paused = false;
          job.resume?.();
        }
        await interaction.update({
          content: jobSummary(job),
          components: makeJobComponents(job),
        });
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith("bcmodal:")) {
      const panelId = interaction.customId.slice("bcmodal:".length);
      const panel = panels.get(panelId);
      if (!panel || panel.ownerId !== interaction.user.id) {
        await interaction.reply({ content: "انتهت صلاحية لوحة الإعلان.", ephemeral: true });
        return;
      }
      const imageUrl = interaction.fields.getTextInputValue("image").trim();
      if (imageUrl) {
        let url;
        try {
          url = new URL(imageUrl);
        } catch {
          await interaction.reply({ content: "رابط الصورة غير صالح.", ephemeral: true });
          return;
        }
        if (url.protocol !== "https:") {
          await interaction.reply({ content: "يجب أن يبدأ رابط الصورة بـ HTTPS.", ephemeral: true });
          return;
        }
      }
      panel.content = interaction.fields.getTextInputValue("content").trim();
      panel.title = interaction.fields.getTextInputValue("title").trim();
      panel.imageUrl = imageUrl;
      panel.previewed = false;
      await interaction.reply({
        content: "تم حفظ الإعلان. ارجع إلى لوحة التحكم لمعاينته أو تعديله.",
        ephemeral: true,
      });
      return;
    }
  } catch (error) {
    console.error("خطأ أثناء معالجة التفاعل:", error);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: "حدث خطأ أثناء تنفيذ الطلب.", ephemeral: true }).catch(console.error);
    }
  }
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`تم تسجيل الدخول باسم ${readyClient.user.tag}`);
  const rest = new REST({ version: "10" }).setToken(token);
  try {
    const route = process.env.GUILD_ID
      ? Routes.applicationGuildCommands(clientId, process.env.GUILD_ID)
      : Routes.applicationCommands(clientId);
    await rest.put(route, { body: [command.toJSON()] });
    console.log("تم تسجيل الأمر /broadcast.");
  } catch (error) {
    console.error("تعذر تسجيل أوامر Slash:", error);
  }
});

client.login(token).catch((error) => {
  console.error("تعذر تسجيل دخول البوت:", error);
  process.exitCode = 1;
});
