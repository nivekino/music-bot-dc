require('dotenv').config();
const { REST, Routes, SlashCommandBuilder } = require('discord.js');

const SNOWFLAKE = /^\d{17,20}$/;

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;

if (!DISCORD_TOKEN) throw new Error('Falta DISCORD_TOKEN en .env');
if (!CLIENT_ID || !SNOWFLAKE.test(CLIENT_ID)) {
  throw new Error(`CLIENT_ID inválido: "${CLIENT_ID}". Debe ser numérico (snowflake).`);
}
if (!GUILD_ID || !SNOWFLAKE.test(GUILD_ID)) {
  throw new Error(`GUILD_ID inválido: "${GUILD_ID}". Copia el ID del servidor (clic derecho → Copiar ID).`);
}

const commands = [
  new SlashCommandBuilder().setName('play')
    .setDescription('Reproduce una canción por URL o búsqueda')
    .addStringOption(o => o.setName('query').setDescription('URL o búsqueda').setRequired(true)),
  new SlashCommandBuilder().setName('skip').setDescription('Saltar la canción actual'),
  new SlashCommandBuilder().setName('stop').setDescription('Detener y limpiar la cola'),
  new SlashCommandBuilder().setName('pause').setDescription('Pausar reproducción'),
  new SlashCommandBuilder().setName('resume').setDescription('Reanudar reproducción'),
  new SlashCommandBuilder().setName('queue').setDescription('Ver la cola')
].map(c => c.toJSON());

const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);

(async () => {
  try {
    console.log('⌛ Registrando comandos (guild)…');
    await rest.put(
      Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
      { body: commands }
    );
    console.log('✅ Comandos registrados en el guild:', GUILD_ID);
  } catch (e) {
    console.error(e);
  }
})();
