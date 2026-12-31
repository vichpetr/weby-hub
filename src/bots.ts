export type Purpose = 'training' | 'ai-search' | 'user' | 'search';

export const PURPOSE_LABEL: Record<Purpose, string> = {
  training: 'Trénink AI',
  'ai-search': 'AI vyhledávání',
  user: 'Dotaz člověka v AI',
  search: 'Běžný vyhledávač',
};

// Matched by user agent, which anyone can fake, so the numbers are what crawlers claim to be.
// More specific names come first: "Applebot-Extended" before "Applebot".
const BOTS: [needle: string, purpose: Purpose][] = [
  ['GPTBot', 'training'],
  ['ClaudeBot', 'training'],
  ['CCBot', 'training'],
  ['Bytespider', 'training'],
  ['meta-externalagent', 'training'],
  ['Amazonbot', 'training'],
  ['Applebot-Extended', 'training'],
  ['cohere-ai', 'training'],
  ['OAI-SearchBot', 'ai-search'],
  ['Claude-SearchBot', 'ai-search'],
  ['PerplexityBot', 'ai-search'],
  ['DuckAssistBot', 'ai-search'],
  ['ChatGPT-User', 'user'],
  ['Claude-User', 'user'],
  ['Perplexity-User', 'user'],
  ['MistralAI-User', 'user'],
  ['meta-externalfetcher', 'user'],
  ['Googlebot', 'search'],
  ['bingbot', 'search'],
  ['SeznamBot', 'search'],
  ['Applebot', 'search'],
  ['DuckDuckBot', 'search'],
  ['YandexBot', 'search'],
];

export function classifyBot(userAgent: string): { bot: string; purpose: Purpose } | null {
  const ua = userAgent.toLowerCase();
  const hit = BOTS.find(([needle]) => ua.includes(needle.toLowerCase()));
  return hit ? { bot: hit[0], purpose: hit[1] } : null;
}

// Other programs that say what they are. "Cubot" is a phone.
const PROGRAM = /(?<!cu)bot|crawl|spider|slurp|preview|fetch|scan|monitor|headless|lighthouse|inspectiontool|googleother|facebookexternal|python|curl|wget|https?:/i;

/** True when the visitor does not even claim to be an ordinary browser. */
export const isDeclaredBot = (userAgent: string): boolean => !userAgent.startsWith('Mozilla/5.0 (') || PROGRAM.test(userAgent) || classifyBot(userAgent) !== null;

/** Chrome and Firefox update themselves and number their versions almost alike. Samsung's browser lags behind on purpose. */
export function browserVersion(userAgent: string): number | null {
  const hit = /SamsungBrowser/.test(userAgent) ? null : /(?:Chrome|CriOS|Firefox|FxiOS)\/(\d+)/.exec(userAgent);
  return hit ? Number(hit[1]) : null;
}

export type Channel = 'ai' | 'search' | 'social' | 'link' | 'ads' | 'email' | 'direct';

export const CHANNEL_LABEL: Record<Channel, string> = {
  ai: 'AI asistenti',
  search: 'Vyhledávače',
  social: 'Sociální sítě',
  link: 'Odkazy',
  ads: 'Reklama',
  email: 'E-mail',
  direct: 'Přímo nebo neznámo',
};

const AI = ['chatgpt.com', 'chat.openai.com', 'claude.ai', 'perplexity.ai', 'gemini.google.com', 'copilot.microsoft.com', 'chat.mistral.ai', 'meta.ai', 'grok.com', 'deepseek.com'];
const SOCIAL = ['facebook.com', 'instagram.com', 'linkedin.com', 't.co', 'x.com', 'twitter.com', 'youtube.com', 'pinterest.com', 'tiktok.com', 'reddit.com', 'threads.net', 'threads.com'];
const SEARCH = ['bing.com', 'search.seznam.cz', 'duckduckgo.com', 'ecosia.org', 'search.brave.com', 'yandex.ru', 'yandex.com', 'search.yahoo.com', 'startpage.com', 'qwant.com'];

const under = (host: string, list: string[]) => list.some((d) => host === d || host.endsWith(`.${d}`));

export function classifyReferrer(host: string): Channel {
  const h = host.toLowerCase();
  if (!h) return 'direct';
  if (under(h, AI)) return 'ai';
  if (under(h, SEARCH) || /^(www\.)?google\.[a-z.]{2,6}$/.test(h)) return 'search';
  return under(h, SOCIAL) ? 'social' : 'link';
}
