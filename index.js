require("dotenv").config({ quiet: true });

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { Client, GatewayIntentBits, MessageFlags, SlashCommandBuilder } = require("discord.js");
const {
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} = require("@discordjs/voice");

const TOKEN = process.env.DISCORD_TOKEN;
const YTDLP = process.env.YTDLP_PATH || "yt-dlp";
// yt-dlp ha bisogno di un runtime JavaScript per YouTube (Node 22+); i cookie servono solo se YouTube blocca l'IP
const YTDLP_EXTRA = (process.env.YTDLP_EXTRA ?? "--js-runtimes node").split(" ").filter(Boolean);
const COOKIES = process.env.YTDLP_COOKIES;

const ARTISTA = "Caparezza";
const DURATA_MAX = 900; // ignoro i video più lunghi di 15 minuti (raccolte, album interi)

// la discografia l'ho scritta a mano in un json, così non dipendo da nessuna API
const DISCOGRAFIA = JSON.parse(
  fs.readFileSync(path.join(__dirname, "discografia.json"), "utf-8")
);

const senzaAccenti = (testo) =>
  testo.toLowerCase().trim().normalize("NFKD").replace(/[̀-ͯ]/g, "");

const soloLettere = (testo) => senzaAccenti(testo).replace(/[^\p{L}\p{N}]/gu, "");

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

// una maratona per server, indicizzata per id del server
const maratone = new Map();

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

function argsYtdlp(...resto) {
  const base = ["--no-warnings", ...YTDLP_EXTRA];
  if (COOKIES) base.push("--cookies", COOKIES);
  return [...base, ...resto];
}

function eseguiYtdlp(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split("\n").pop() || `yt-dlp uscito con codice ${code}`));
    });
  });
}

// cerco il brano su YouTube come "Caparezza - titolo" e prendo il risultato migliore
async function cercaVideo(titolo) {
  let out;
  try {
    out = await eseguiYtdlp(
      argsYtdlp("--flat-playlist", "--dump-json", `ytsearch5:${ARTISTA} - ${titolo}`)
    );
  } catch (e) {
    console.error(`Ricerca fallita per "${titolo}":`, e.message);
    return null;
  }
  const risultati = out
    .split("\n")
    .filter(Boolean)
    .map((riga) => {
      try {
        return JSON.parse(riga);
      } catch {
        return null;
      }
    })
    .filter((v) => v && v.id && (!v.duration || v.duration <= DURATA_MAX));
  if (!risultati.length) return null;
  // preferisco il primo risultato che contiene il titolo, altrimenti prendo il primo
  const chiave = soloLettere(titolo);
  const v = risultati.find((x) => soloLettere(x.title || "").includes(chiave)) || risultati[0];
  return { id: v.id, titolo: v.title };
}

// avvio yt-dlp che scrive l'audio su stdout: lo legge ffmpeg tramite @discordjs/voice
function avviaStream(video) {
  const proc = spawn(
    YTDLP,
    argsYtdlp("--no-playlist", "-q", "-f", "bestaudio/best", "-o", "-", `https://www.youtube.com/watch?v=${video.id}`),
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  proc.stdout.on("error", () => {});
  proc.stderr.on("data", (d) => console.error("yt-dlp:", String(d).trim()));
  proc.on("error", (e) => console.error("Non riesco ad avviare yt-dlp:", e.message));
  return proc;
}

function provaComando(comando, args) {
  return new Promise((resolve) => {
    const p = spawn(comando, args, { stdio: "ignore" });
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  });
}

async function controllaStrumenti() {
  const [yt, ff] = await Promise.all([
    provaComando(YTDLP, ["--version"]),
    provaComando("ffmpeg", ["-version"]),
  ]);
  return { yt, ff };
}

async function entra(canale) {
  const connessione = joinVoiceChannel({
    channelId: canale.id,
    guildId: canale.guild.id,
    adapterCreator: canale.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  try {
    await entersState(connessione, VoiceConnectionStatus.Ready, 20000);
  } catch (e) {
    connessione.destroy();
    throw e;
  }
  return connessione;
}

function suona(m, brano) {
  const proc = avviaStream(brano.video);
  m.processo = proc;
  m.player.play(createAudioResource(proc.stdout, { inputType: StreamType.Arbitrary }));
}

function chiudi(gid) {
  const m = maratone.get(gid);
  if (!m) return;
  maratone.delete(gid);
  m.player.stop(true);
  m.processo?.kill("SIGKILL");
  if (m.connessione.state.status !== VoiceConnectionStatus.Destroyed) m.connessione.destroy();
}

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
  const s = await controllaStrumenti();
  if (!s.yt) console.warn("yt-dlp non trovato: senza non posso riprodurre nulla.");
  if (!s.ff) console.warn("ffmpeg non trovato: senza non posso riprodurre nulla.");
  console.log(`CapaSound online come ${client.user.tag}`);
});

async function avviaMaratona(interaction) {
  const gid = interaction.guildId;
  if (maratone.has(gid)) {
    return interaction.reply({
      content: "C'è già una maratona in corso, fermala con /stop.",
      flags: MessageFlags.Ephemeral,
    });
  }
  const canaleVocale = interaction.member?.voice?.channel;
  if (!canaleVocale) {
    return interaction.reply({
      content: "Entra prima in un canale vocale.",
      flags: MessageFlags.Ephemeral,
    });
  }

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

  const s = await controllaStrumenti();
  if (!s.yt || !s.ff) {
    const mancano = [!s.yt && "yt-dlp", !s.ff && "ffmpeg"].filter(Boolean).join(" e ");
    return interaction.reply({
      content: `Sul server manca ${mancano}.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  await interaction.deferReply();
  let connessione;
  try {
    connessione = await entra(canaleVocale);
  } catch (e) {
    return interaction.editReply(`Non riesco a entrare nel canale: ${e.message}`);
  }
  const player = createAudioPlayer();
  connessione.subscribe(player);

  const m = { gid, connessione, player, processo: null };
  maratone.set(gid, m);

  const video = await cercaVideo(brani[0][1]);
  if (!video) {
    chiudi(gid);
    return interaction.editReply("Non ho trovato il brano su YouTube.");
  }
  suona(m, { video });
  await interaction.editReply(`Sto suonando: ${video.titolo}`);
}

async function fermaMaratona(interaction) {
  const m = maratone.get(interaction.guildId);
  if (!m) {
    return interaction.reply({
      content: "Nessuna maratona in corso.",
      flags: MessageFlags.Ephemeral,
    });
  }
  await interaction.reply("Fermo tutto.");
  chiudi(interaction.guildId);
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
    } else if (interaction.deferred && !interaction.replied) {
      interaction.editReply("Qualcosa è andato storto.").catch(() => {});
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
