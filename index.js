require("dotenv").config({ quiet: true });

const fs = require("fs");
const path = require("path");
const { Client, GatewayIntentBits, MessageFlags, SlashCommandBuilder } = require("discord.js");

const TOKEN = process.env.DISCORD_TOKEN;

const ARTISTA = "Caparezza";

// la discografia l'ho scritta a mano in un json, così non dipendo da nessuna API
const DISCOGRAFIA = JSON.parse(
  fs.readFileSync(path.join(__dirname, "discografia.json"), "utf-8")
);

const senzaAccenti = (testo) =>
  testo.toLowerCase().trim().normalize("NFKD").replace(/[̀-ͯ]/g, "");

function trovaAlbum(testo) {
  // restituisce { trovati, mancanti }
  if (["tutti", "tutto", "tutti gli album"].includes(senzaAccenti(testo))) {
    return { trovati: [...DISCOGRAFIA].sort((a, b) => a.anno - b.anno), mancanti: [] };
  }

  const trovati = [];
  const mancanti = [];
  for (const parte of testo.split(",")) {
    const p = senzaAccenti(parte);
    if (!p) continue;
    const match =
      DISCOGRAFIA.find(
        (a) =>
          senzaAccenti(a.album) === p ||
          (a.alias || []).some((x) => senzaAccenti(x) === p)
      ) || DISCOGRAFIA.find((a) => senzaAccenti(a.album).includes(p));
    if (!match) mancanti.push(parte.trim());
    else if (!trovati.includes(match)) trovati.push(match);
  }
  return { trovati, mancanti };
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

const comandi = [
  new SlashCommandBuilder()
    .setName("maratona")
    .setDescription(`Avvia una maratona di ${ARTISTA}`)
    .setDMPermission(false)
    .addStringOption((o) =>
      o
        .setName("album")
        .setDescription("Uno o più album separati da virgola oppure 'tutti'")
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Interrompe la maratona in corso")
    .setDMPermission(false),
].map((c) => c.toJSON());

client.once("clientReady", async () => {
  await client.application.commands.set(comandi);
  console.log(`CapaSound online come ${client.user.tag}`);
});

async function avviaMaratona(interaction) {
  const testo = interaction.options.getString("album", true);
  const elenco = DISCOGRAFIA.map((a) => a.album).join(", ");

  const { trovati, mancanti } = trovaAlbum(testo);
  if (mancanti.length || !trovati.length) {
    return interaction.reply({
      content: `Album non trovato: ${mancanti.join(", ") || testo}\nDisponibili: ${elenco}`,
      flags: MessageFlags.Ephemeral,
    });
  }

  const brani = trovati.flatMap((a) =>
    a.tracce.filter((t) => !(a.skit || []).includes(t)).map((t) => [a.album, t])
  );

  return interaction.reply({
    content: `Trovati ${trovati.length} album, ${brani.length} brani.`,
    flags: MessageFlags.Ephemeral,
  });
}

async function fermaMaratona(interaction) {
  await interaction.reply({ content: "Nessuna maratona in corso.", flags: MessageFlags.Ephemeral });
}

client.on("interactionCreate", async (interaction) => {
  try {
    if (!interaction.isChatInputCommand() || !interaction.inGuild()) return;
    if (interaction.commandName === "maratona") await avviaMaratona(interaction);
    else if (interaction.commandName === "stop") await fermaMaratona(interaction);
  } catch (e) {
    console.error("Errore nel comando:", e);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      interaction
        .reply({ content: "Qualcosa è andato storto.", flags: MessageFlags.Ephemeral })
        .catch(() => {});
    }
  }
});

if (require.main === module) {
  if (!TOKEN) {
    console.error("Manca DISCORD_TOKEN nel file .env");
    process.exit(1);
  }
  client.login(TOKEN);
}

module.exports = { trovaAlbum, DISCOGRAFIA };
