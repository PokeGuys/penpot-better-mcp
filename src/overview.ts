import { GatewayError } from './errors.js';

// Every script needs these. Agents read the other sections on request.
const core = ['Executing Code', 'Core Shape Properties and Methods', 'Text Elements'];
const reminder = 'Gateway instructions still override this text. Use open_page instead of penpot.openPage, and Plugin media APIs instead of import_image.';

interface Section { title: string; topics: string[]; text: string }

function split(text: string) {
  const sections: Section[] = [];
  let fenced = false;
  // The closing note says the whole overview was read, which is untrue here.
  for (const line of text.replace(/\n--\nYou have hereby read[\s\S]*$/, '').split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#{1,3}) (.+)$/.exec(line);
    const title = heading?.[2].replaceAll('`', '').trim();
    if (heading?.[1] === '#') { sections.push({ title: title!, topics: [], text: line }); continue; }
    const current = sections.at(-1);
    if (!current) continue;
    if (title) current.topics.push(title);
    current.text += '\n' + line;
  }
  return sections;
}

const list = (sections: Section[]) => sections.map(s => `- ${s.title}${s.topics.length ? `: ${s.topics.join(', ')}` : ''}`).join('\n');
const join = (sections: Section[]) => sections.map(s => s.text.trim()).join('\n\n');

/** Select parts of the official overview. An unfamiliar layout is returned whole. */
export function selectOverview(text: string, wanted?: string[]) {
  if (wanted?.some(name => name.toLowerCase() === 'all')) return text;
  const sections = split(text);
  if (!wanted) {
    if (!core.every(title => sections.some(s => s.title === title))) return text;
    const rest = sections.filter(s => !core.includes(s.title));
    return `${join(sections.filter(s => core.includes(s.title)))}\n\n# Other sections\n\nBefore using what a section covers, read it with high_level_overview({sections:["Layout Systems"]}). Several titles per call are fine.\n${list(rest)}`;
  }
  // Agents may copy a whole line of the list, "Title: topic, topic".
  const names = wanted.map(name => name.replaceAll('`', '').split(':')[0].trim().toLowerCase());
  const matches = (s: Section, name: string) => [s.title, ...s.topics].some(title => title.toLowerCase().includes(name));
  const unknown = names.filter(name => !name || !sections.some(s => matches(s, name)));
  if (unknown.length) throw new GatewayError('UNKNOWN_SECTION', 'Choose section titles from this list, or "all".', false,
    { unknown, sections: sections.map(s => s.title) });
  return `${reminder}\n\n${join(sections.filter(s => names.some(name => matches(s, name))))}`;
}
