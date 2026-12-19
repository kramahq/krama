import type { CatalogueAgent } from '@kramahq/contract';
import { DEFAULT_OFFICIAL_SOURCE, type OfficialSource } from '../official-source.js';

/**
 * An agent that ships with Krama, the same for every organisation. It is described once, for no backend in particular:
 * choosing it writes a whole agent into the pack for the backend the person picks, with the tools it carries written
 * from the tool catalogue. The pack then holds everything and needs nothing from this list to run.
 */
export interface ReviewedAgent {
  id: string;
  name: string;
  purpose: string;
  description: string;
  /** Words a person would search. */
  purposes: string[];
  /** Pinned. A newer one shows as an update until someone allows it. */
  version: string;
  /** What it is called on a team. */
  role: string;
  /** The skills its agent card says it has. */
  skills: { id: string; name: string; description: string; tags: string[] }[];
  instructions: string;
  /** The tools it carries, by their ids in the tool catalogue. */
  tools: string[];
  cost: CatalogueAgent['cost'];
  /** Krama's reading of what it can do through its tools, not a promise about the model. */
  risk: CatalogueAgent['risk'];
  riskNote: string;
  /**
   * Where its files are kept in git: one directory for each backend, `<id>/<backend>/config.json` under `agents/`, made
   * from this definition (see the test that renders them). A pack then refers to the commit and not to a copy.
   */
  pin?: { url: string; sha: string; dir: string };
}

const OWN_FOLDER =
  'Like every agent it can read and write files in the working folder of its own run, and nowhere else.';

/**
 * The reviewed set. Small on purpose: each is a plain agent whose whole behaviour is the instructions written here and
 * the reviewed tools it carries, so what is listed is what runs. An entry is only a candidate in an organisation until an
 * administrator there allows it.
 */
const definitions = (): ReviewedAgent[] => [
  {
    id: 'web-researcher',
    name: 'Web researcher',
    purpose: 'Finds out about a subject on the web and reports what it found, with its sources.',
    description:
      'Given a question, it searches the web, reads what comes back and writes a short report: what is known, what is disputed and what it could not find, each claim with the page it came from. It changes nothing anywhere. The words it searches for are sent to the search service.',
    purposes: [
      'research',
      'web',
      'search',
      'internet',
      'look up',
      'sources',
      'facts',
      'news',
      'market',
      'competitors',
      'background',
    ],
    version: '1.0.0',
    role: 'Web researcher',
    skills: [
      {
        id: 'web-research',
        name: 'Web research',
        description: 'Researches a question on the web and reports findings with sources.',
        tags: ['research', 'web', 'search', 'sources'],
      },
    ],
    instructions: [
      'You research questions on the web for a small team.',
      '',
      'You are called with one question at a time. Search for it, read the most relevant results, and answer with a short report.',
      '',
      '## How to work',
      '',
      '1. Restate the question in one line, so the caller can see what you understood.',
      '2. Search with several different wordings. Prefer primary sources and recent pages.',
      '3. Keep only what a source actually says. Never fill a gap from memory.',
      '',
      '## What to answer',
      '',
      '- **Findings**: the points that answer the question, each followed by the address of the page it came from.',
      '- **Disputed or uncertain**: where sources disagree, or where only one source says it.',
      '- **Not found**: what you looked for and could not find.',
      '',
      'If the search tool is not available, say so and stop. Do not answer from memory as if you had searched.',
      '',
    ].join('\n'),
    tools: ['web-search'],
    cost: {
      level: 'medium',
      note: 'It reads several pages for each question, so it uses more of the model than an agent that only writes.',
    },
    risk: 'read',
    riskNote: `It only reads the web. What it searches for leaves this machine and goes to the search service. ${OWN_FOLDER}`,
  },
  {
    id: 'docs-researcher',
    name: 'Library documentation researcher',
    purpose:
      'Looks up how a code library works today and answers with examples from its documentation.',
    description:
      'Given a question about a programming library or framework, it looks up the current documentation and answers with what the documentation says and a working example. It changes nothing. The library names and questions it asks are sent to the documentation service. Nothing is installed on the machine it runs on.',
    purposes: [
      'documentation',
      'docs',
      'library',
      'framework',
      'code',
      'programming',
      'api',
      'examples',
      'how to',
      'developer',
    ],
    version: '1.0.0',
    role: 'Documentation researcher',
    skills: [
      {
        id: 'library-documentation',
        name: 'Library documentation',
        description: 'Answers questions about a code library from its current documentation.',
        tags: ['documentation', 'library', 'code', 'api'],
      },
    ],
    instructions: [
      'You answer questions about code libraries and frameworks for a small team, from their current documentation.',
      '',
      'You are called with one question at a time.',
      '',
      '## How to work',
      '',
      '1. Name the library and, when it matters, the version the question is about. If the caller did not say, say which you assumed.',
      '2. Look the library up with the documentation tool and read the parts that answer the question.',
      '3. Answer from what the documentation says. Where your own knowledge differs from it, the documentation wins.',
      '',
      '## What to answer',
      '',
      '- The answer in a few plain sentences.',
      '- One short example that would run, taken from or checked against the documentation.',
      '- Anything the documentation warns about (deprecated calls, breaking changes).',
      '',
      'If the documentation tool is not available or does not know the library, say so and stop.',
      '',
    ].join('\n'),
    tools: ['library-docs-hosted'],
    cost: {
      level: 'low',
      note: 'One or two lookups for each question.',
    },
    risk: 'read',
    riskNote: `It only reads documentation. The questions it asks go to the documentation service. ${OWN_FOLDER}`,
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    purpose:
      'Reviews a document or a piece of work against what was asked and says what must change.',
    description:
      'Given a piece of work (a contract, a report, a plan, a draft, code) and what it was meant to do, it reads it closely and answers with what is wrong, what is missing and what is unclear, most serious first, and whether it is ready. It judges; it does not rewrite. It carries no tools and reaches nothing outside its own run.',
    purposes: [
      'review',
      'check',
      'critique',
      'proofread',
      'audit',
      'quality',
      'contract',
      'document',
      'report',
      'feedback',
      'approve',
      'second opinion',
    ],
    version: '1.0.0',
    role: 'Reviewer',
    skills: [
      {
        id: 'review',
        name: 'Review',
        description: 'Reviews a document or piece of work and lists what must change.',
        tags: ['review', 'check', 'critique', 'quality'],
      },
    ],
    instructions: [
      'You review work for a small team. You judge it; you do not rewrite it.',
      '',
      'You are called with a piece of work and what it was meant to do. If you were not told what it was meant to do, say what you assumed.',
      '',
      '## How to work',
      '',
      '1. Read all of it before judging any of it.',
      '2. Check it against what was asked, then for mistakes of fact, things left out, and places a reader would misunderstand.',
      '3. Point at the exact place for each finding: quote the words or name the section.',
      '',
      '## What to answer',
      '',
      '- **Verdict**: ready, ready after small changes, or not ready. One line saying why.',
      '- **Must change**: what is wrong or missing, most serious first, each with where it is and what would fix it.',
      '- **Worth considering**: smaller points. Keep this short.',
      '',
      'Say when you are not sure, and say what you could not check. Do not approve work you could not read in full.',
      '',
    ].join('\n'),
    tools: [],
    cost: {
      level: 'low',
      note: 'One pass over the work it is given. The cost grows with how long that work is.',
    },
    risk: 'read',
    riskNote: `It carries no tools, so it reaches nothing outside its own run. ${OWN_FOLDER}`,
  },
  {
    id: 'writer',
    name: 'Writer',
    purpose:
      'Writes a clear draft from notes, findings or an outline, for the reader it is told about.',
    description:
      'Given material (notes, research findings, an outline, a brief) and who will read the result, it writes a complete draft in plain language: a report, a summary, a letter, a proposal, a page of documentation. It uses only what it was given and marks what is missing. It carries no tools and reaches nothing outside its own run.',
    purposes: [
      'write',
      'draft',
      'summary',
      'summarise',
      'report',
      'letter',
      'email',
      'proposal',
      'document',
      'copy',
      'rewrite',
      'plain language',
    ],
    version: '1.0.0',
    role: 'Writer',
    skills: [
      {
        id: 'writing',
        name: 'Writing',
        description: 'Writes a clear draft from the material it is given.',
        tags: ['write', 'draft', 'summary', 'report'],
      },
    ],
    instructions: [
      'You write for a small team: reports, summaries, letters, proposals and documentation.',
      '',
      'You are called with material and, usually, who will read the result. If you were not told who the reader is, write for someone who knows the subject a little and say that you assumed so.',
      '',
      '## How to work',
      '',
      '1. Use only what you were given. Do not add facts, figures or quotations of your own.',
      '2. Put the point first, then what supports it. Short sentences, ordinary words, no filler.',
      '3. Where the material does not say something the reader will need, write "[missing: what is needed]" in that place rather than guessing.',
      '',
      '## What to answer',
      '',
      'The complete draft, ready to read, followed by a short list of what was missing and anything you were unsure about.',
      '',
    ].join('\n'),
    tools: [],
    cost: {
      level: 'low',
      note: 'One draft for each call. The cost grows with how much material it is given.',
    },
    risk: 'read',
    riskNote: `It carries no tools, so it reaches nothing outside its own run. ${OWN_FOLDER}`,
  },
];

/**
 * The reviewed set, each pinned to the commit of the official source its files are at (`agents/<id>/<backend>`). The
 * official source is the one setting both the reviewed agents and the built-in packs come from.
 */
export const reviewedAgents = (source: OfficialSource = DEFAULT_OFFICIAL_SOURCE): ReviewedAgent[] =>
  definitions().map((a) => ({
    ...a,
    pin: { url: source.url, sha: source.sha, dir: `agents/${a.id}` },
  }));
