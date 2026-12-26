// Textos da pagina de carregamento. A chave e o texto original do Unreal; o que faltar aparece em ingles.
window.ueStrings = window.ueStrings || {};
window.ueStrings.pt = {
  'Loading': 'Carregando', 'Start-up steps': 'Etapas', 'Checking the browser': 'Verificando o navegador',
  'Finding the graphics card': 'Procurando a placa de vídeo', 'Picking the settings': 'Escolhendo os ajustes',
  'Downloading the game': 'Baixando o jogo', 'Downloading the game...': 'Baixando o jogo...',
  'Starting the engine': 'Iniciando', 'Loading the level': 'Montando a mesa',  'Ready': 'Pronto',
  'Ready: preparing shaders...': 'Pronto: preparando o visual...', 'Starting...': 'Iniciando...',
  'Tap to start': 'Toque para começar', 'Click or press a key for sound': 'Clique ou aperte uma tecla para ligar o som',
  'Turn your phone sideways to play': 'Vire o celular de lado para jogar',
  'Copy the link for Chrome': 'Copiar o link para o Chrome', 'Copied: paste it into Chrome': 'Copiado: cole no Chrome',
  'Get Chrome': 'Baixar o Chrome', 'Open the link': 'Abrir o link', 'Reload': 'Recarregar', 'Play again': 'Jogar de novo',
  'Show details': 'Ver detalhes', 'Download the log': 'Baixar o registro', 'Send a report': 'Enviar relatório',
  'Thanks for playing': 'Obrigado por jogar', 'The game has ended.': 'O jogo foi encerrado.', 'The game stopped.': 'O jogo parou.',
  'The connection was lost.': 'A conexão caiu.',
  'The connection to the game server was lost while the game was downloading. Reload to continue the download.': 'A conexão caiu durante o download. Recarregue para continuar.',
  'This browser has no room to keep the game, so it downloads again on the next visit.': 'O navegador está sem espaço para guardar o jogo: ele será baixado de novo na próxima visita.',
  'Seeing this in a link preview? Open the page in Safari to play.': 'Está vendo uma prévia do link? Abra a página no Safari para jogar.'
};
// textos com contagem ("Loading the level... 12 s") nao tem chave fixa
window.ueStrings.pt = new Proxy(window.ueStrings.pt, { get: (t, k) => t[k] || (typeof k === 'string' && k.startsWith('Loading the level...') ? 'Montando a mesa...' + k.slice(20) : undefined) });
