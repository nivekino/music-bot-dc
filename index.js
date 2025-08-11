require('dotenv').config();

// Debe ir ANTES de requerir '@discordjs/voice'
process.env.FFMPEG_PATH = require('ffmpeg-static');

const { Client, GatewayIntentBits, Events } = require('discord.js');
const {
    joinVoiceChannel,
    createAudioPlayer,
    createAudioResource,
    AudioPlayerStatus,
    NoSubscriberBehavior,
    getVoiceConnection,
    demuxProbe,
    generateDependencyReport, // si quieres imprimirlo
} = require('@discordjs/voice');

const playdl = require('play-dl');
const ytdl = require('@distube/ytdl-core');

// (opcional, solo para debug)
console.log(generateDependencyReport());

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

// Cola por guild: { connection, player, queue: [{title, url}], nowPlaying }
const queues = new Map();

const YT_WATCH = (id) => `https://www.youtube.com/watch?v=${id}`;
const isHttpUrl = (s) => /^https?:\/\//i.test(s);

function normalizeYoutubeUrl(u) {
    try {
        const url = new URL(u);
        // youtu.be/<id> → watch?v=<id>
        if (url.hostname === 'youtu.be') {
            const vid = url.pathname.slice(1);
            if (vid) return YT_WATCH(vid);
        }
        // youtube.com/shorts/<id> → watch?v=<id>
        if (url.hostname.includes('youtube.com') && url.pathname.startsWith('/shorts/')) {
            const vid = url.pathname.split('/')[2];
            if (vid) return YT_WATCH(vid);
        }
        return u;
    } catch {
        return u;
    }
}

function toSafeTrack(obj) {
    // Acepta distintas formas desde play-dl (video_info, search, playlist items)
    const id = obj?.id || obj?.videoId || obj?.video_id;
    const title = obj?.title || obj?.name || obj?.video_details?.title;
    let url = obj?.url || obj?.video_url || obj?.video_details?.url;
    if (!url && id) url = YT_WATCH(id);
    if (url && !isHttpUrl(url)) url = normalizeYoutubeUrl(url);

    if (url && isHttpUrl(url)) {
        return { title: title || url, url };
    }
    return null; // descartar
}

function getOrCreateGuildQueue(guildId, voiceChannel) {
    let data = queues.get(guildId);
    if (!data) {
        const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId,
            adapterCreator: voiceChannel.guild.voiceAdapterCreator,
            selfDeaf: true,
        });

        const player = createAudioPlayer({
            behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
        });

        // Logs de estado del player
        player.on(AudioPlayerStatus.Playing, () => {
            console.log('▶️ Reproduciendo ahora:', data.nowPlaying?.title);
        });

        player.on('error', (e) => {
            console.error('AudioPlayer error:', e);
        });

        connection.subscribe(player);

        data = { connection, player, queue: [], nowPlaying: null, textChannelId: null };
        queues.set(guildId, data);

        // Cuando termina una pista, intenta reproducir la siguiente
        player.on(AudioPlayerStatus.Idle, () => {
            if (data.queue.length > 0) {
                playNext(guildId);
            } else {
                data.nowPlaying = null;
            }
        });

        player.on('error', (err) => {
            console.error('Player error:', err);
            if (data.queue.length > 0) playNext(guildId);
        });
    }
    return data;
}

function replyInChunks(interaction, text, chunkSize = 1900) {
    const chunks = [];
    for (let i = 0; i < text.length; i += chunkSize) {
        chunks.push(text.slice(i, i + chunkSize));
    }
    // manda el primero con reply, los demás con followUp
    return interaction.reply(chunks[0]).then(async () => {
        for (let j = 1; j < chunks.length; j++) {
            await interaction.followUp(chunks[j]);
        }
    });
}

async function resolveQuery(query) {
    if (isHttpUrl(query)) {
        const fixed = normalizeYoutubeUrl(query);

        // Playlist
        if (/([?&])list=([a-zA-Z0-9_-]+)/.test(fixed)) {
            const pl = await playdl.playlist_info(fixed, { incomplete: true });
            const vids = await pl.all_videos();
            const tracks = vids.map(toSafeTrack).filter(Boolean);
            if (!tracks.length) throw new Error('Playlist sin videos válidos.');
            return tracks; // array
        }

        // Video individual
        const info = await playdl.video_basic_info(fixed);
        const track = toSafeTrack({
            id: info?.video_details?.id,
            title: info?.video_details?.title,
            url: info?.video_details?.url || fixed,
        });
        if (!track) throw new Error('No pude construir la URL del video.');
        return track;
    }

    // Búsqueda
    const res = await playdl.search(query, { limit: 1, source: { youtube: 'video' } });
    if (!res.length) throw new Error('Sin resultados.');
    const track = toSafeTrack(res[0]);
    if (!track) throw new Error('El resultado no tiene URL válida.');
    return track;
}

async function playNext(guildId) {
    const data = queues.get(guildId);
    if (!data || data.queue.length === 0) return;

    const track = data.queue.shift();
    if (!track?.url) {
        console.warn('Track sin URL, se salta:', track);
        return playNext(guildId);
    }

    data.nowPlaying = track;

    try {
        // 1) Intentar con play-dl
        const s = await playdl.stream(track.url, { quality: 2 });
        const resource = createAudioResource(s.stream, { inputType: s.type });
        data.player.play(resource);
    } catch (err1) {
        console.warn('play-dl falló, probando @distube/ytdl-core...', err1?.code || err1?.message);

        try {
            const ytdlStream = ytdl(track.url, {
                filter: 'audioonly',
                quality: 'highestaudio',
                highWaterMark: 1 << 25,
                dlChunkSize: 0,
                requestOptions: { headers: { 'accept-language': 'en-US,en;q=0.5' } },
            });

            // evita crash por 'error' no manejado
            ytdlStream.on('error', (e) => {
                console.error('Stream ytdl error:', e);
            });

            // (opcional) un timeout de 15s si no llega data
            const noDataTimer = setTimeout(() => {
                try {
                    ytdlStream.destroy();
                } catch {}
            }, 15000);
            ytdlStream.once('data', () => clearTimeout(noDataTimer));

            const probed = await demuxProbe(ytdlStream);
            const resource = createAudioResource(probed.stream, { inputType: probed.type });
            data.player.play(resource);
        } catch (err2) {
            console.error('También falló ytdl:', err2);
            return playNext(guildId);
        }
    }

    // (Opcional) anunciar
    try {
        const channel = data.textChannelId && (await client.channels.fetch(data.textChannelId).catch(() => null));
        if (channel?.isTextBased()) channel.send(`🎵 Ahora: **${track.title}**`);
    } catch {}
}

client.once(Events.ClientReady, (c) => {
    console.log(`✅ Conectado como ${c.user.tag}`);
});

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    const { commandName } = interaction;

    try {
        if (commandName === 'play') {
            const query = interaction.options.getString('query', true);
            const member = await interaction.guild.members.fetch(interaction.user.id);
            const voiceChannel = member.voice.channel;

            if (!voiceChannel) {
                return interaction.reply({ content: 'Debes estar en un canal de voz.', ephemeral: true });
            }

            await interaction.deferReply();
            try {
                const resolved = await resolveQuery(query);
                const queueData = getOrCreateGuildQueue(interaction.guildId, voiceChannel);
                queueData.textChannelId = interaction.channelId;

                if (Array.isArray(resolved)) {
                    const before = queueData.queue.length;
                    for (const t of resolved) if (t?.url) queueData.queue.push(t);
                    const added = queueData.queue.length - before;
                    await interaction.editReply(`➕ Añadidos **${added}** temas de la playlist.`);
                } else {
                    queueData.queue.push(resolved);
                    await interaction.editReply(`➕ Añadida: **${resolved.title}**`);
                }

                console.log(
                    'Cola (titles):',
                    queueData.queue.map((t) => t.title)
                );
                console.log(
                    'Cola (urls):',
                    queueData.queue.map((t) => t.url)
                );

                if (queueData.player.state.status !== AudioPlayerStatus.Playing && !queueData.nowPlaying) {
                    await playNext(interaction.guildId);
                }
            } catch (err) {
                console.error('Error en /play:', err);
                await interaction.editReply('No pude procesar ese enlace/búsqueda. Prueba con otro video o playlist.');
            }
        } else if (commandName === 'skip') {
            const data = queues.get(interaction.guildId);
            if (!data || (!data.nowPlaying && data.queue.length === 0)) {
                return interaction.reply({ content: 'No hay nada reproduciéndose.', ephemeral: true });
            }
            data.player.stop(true);
            return interaction.reply('⏭️ Saltado.');
        } else if (commandName === 'stop') {
            const data = queues.get(interaction.guildId);
            if (data) {
                data.queue = [];
                data.player.stop(true);
                const conn = getVoiceConnection(interaction.guildId);
                if (conn) conn.destroy();
                queues.delete(interaction.guildId);
            }
            return interaction.reply('⏹️ Detenido y cola limpiada.');
        } else if (commandName === 'pause') {
            const data = queues.get(interaction.guildId);
            if (!data || data.player.state.status !== 'playing') {
                return interaction.reply({ content: 'No hay reproducción activa.', ephemeral: true });
            }
            data.player.pause();
            return interaction.reply('⏸️ Pausado.');
        } else if (commandName === 'resume') {
            const data = queues.get(interaction.guildId);
            if (!data || data.player.state.status !== 'paused') {
                return interaction.reply({ content: 'No está pausado.', ephemeral: true });
            }
            data.player.unpause();
            return interaction.reply('▶️ Reanudado.');
        } else if (commandName === 'queue') {
            const data = queues.get(interaction.guildId);
            if (!data || (!data.nowPlaying && data.queue.length === 0)) {
                return interaction.reply('La cola está vacía.');
            }

            const MAX = 15; // muestra hasta 15
            const lines = data.queue.map((t, i) => `${i + 1}. ${t.title}`);
            const shown = lines.slice(0, MAX).join('\n');
            const remaining = Math.max(0, lines.length - MAX);

            const now = data.nowPlaying ? `🎵 Ahora: **${data.nowPlaying.title}**\n` : '';
            const suffix = remaining > 0 ? `\n… y **${remaining}** más` : '';

            return interaction.reply(`${now}📜 Cola:\n${shown || '(sin más temas)'}${suffix}`);
        }
    } catch (err) {
        console.error(err);
        if (interaction.deferred || interaction.replied) {
            interaction.editReply('Ocurrió un error 🤕');
        } else {
            interaction.reply({ content: 'Ocurrió un error 🤕', ephemeral: true });
        }
    }
});

client.login(process.env.DISCORD_TOKEN);