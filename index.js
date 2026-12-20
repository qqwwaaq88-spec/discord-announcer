const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
} = require("discord.js");
const { randomUUID } = require("node:crypto");

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.CLIENT_ID;
if (!token || !clientId) {
  throw new Error("يجب تعيين DISCORD_TOKEN و CLIENT_ID في متغيرات البيئة.");
}

const configuredChannelIds = (process.env.BC_CHANNEL_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);

const adminIds = new Set(
  (process.env.ADMIN_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

const delayMs = Math.max(
  1000,
  Math.min(5000, Number.parseInt(process.env.BC_DELAY_MS || "2000", 10) || 2000)
);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers, // مطلوب لجلب أعضاء السيرفر وإرسال DM
  ],
});

const panels = new Map();
const jobs = new Map();

const command = new SlashCommandBuilder()
  .setName("broadcast")
  .setDescription("إرسال إعلان إلى القنوات المعتمدة أو إلى الخاص")
  .addStringOption((opt) =>
    opt
      .setName("mode")
      .setDescription("طريقة الإرسال")
      .setRequired(true)
      .addChoices(
        { name: "قنوات الشات", value: "channels" },
        { name: "الخاص (DM)", value: "dm" }
      )
  )
  .addStringOption((opt) =>
    opt
      .setName("message")
      .setDescription("نص الإعلان")
      .setRequired(true)
  );

function isAuthorized(interaction) {
  return (
    interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator) ||
    adminIds.has(interaction.user.id)
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendBroadcastChannels(guild, messageContent, delay) {
  let sent = 0;
  let failed = 0;

  for (const channelId of configuredChannelIds) {
    try {
      const channel = await guild.channels.fetch(channelId);
      if (!channel || !channel.isTextBased()) {
        failed++;
        continue;
      }
      await channel.send(messageContent);
      sent++;
    } catch {
      failed++;
    }
    await sleep(delay);
  }

  return { sent, failed };
}

async function sendBroadcastDMs(guild, messageContent, delay) {
  const members = await guild.members.fetch();
  let sent = 0;
  let failed = 0;
  let closedDm = 0;

  for (const [, member] of members) {
    if (member.user.bot) continue;

    try {
      await member.send(messageContent);
      sent++;
    } catch (err) {
      if (err?.code === 50007) {
        closedDm++;
      } else {
        failed++;
      }
    }
    await sleep(delay);
  }

  return { sent, failed, closedDm };
}

client.once("ready", async () => {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationCommands(clientId), {
    body: [command.toJSON()],
  });
  console.log(`Logged in as ${client.user.tag}`);
});

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand() || interaction.commandName !== "broadcast") {
    return;
  }

  if (!interaction.guild || !isAuthorized(interaction)) {
    return interaction.reply({
      content: "ليس لديك صلاحية استخدام هذا الأمر.",
      ephemeral: true,
    });
  }

  const mode = interaction.options.getString("mode", true);
  const message = interaction.options.getString("message", true);
  const jobId = randomUUID().slice(0, 8);
  jobs.set(jobId, { mode, by: interaction.user.id });

  await interaction.deferReply({ ephemeral: true });

  try {
    if (mode === "channels") {
      if (!configuredChannelIds.length) {
        return interaction.editReply(
          "لم يتم إعداد قنوات الإعلان. أضف IDs إلى BC_CHANNEL_IDS في ملف البيئة."
        );
      }

      const res = await sendBroadcastChannels(interaction.guild, message, delayMs);
      return interaction.editReply(
        `تم إرسال البرودكاست إلى القنوات (${jobId})\n• نجح: ${res.sent}\n• فشل: ${res.failed}`
      );
    }

    const res = await sendBroadcastDMs(interaction.guild, message, delayMs);
    return interaction.editReply(
      `تم إرسال البرودكاست بالخاص (${jobId})\n• وصل: ${res.sent}\n• الخاص مقفل: ${res.closedDm}\n• فشل آخر: ${res.failed}`
    );
  } catch (err) {
    console.error("Broadcast error:", err);
    return interaction.editReply("حدث خطأ أثناء تنفيذ الطلب.");
  }
});

client.login(token);
