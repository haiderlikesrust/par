/** The docs' table of contents. Each id is a section on the page. */
export interface DocLink {
  id: string;
  label: string;
}

export interface DocGroup {
  title: string;
  items: DocLink[];
}

export const DOC_GROUPS: DocGroup[] = [
  {
    title: 'Start here',
    items: [
      { id: 'overview', label: 'What Parry is' },
      { id: 'quick-start', label: 'Quick start' },
    ],
  },
  {
    title: 'The Shield',
    items: [
      { id: 'rescues', label: 'How a rescue works' },
      { id: 'calculator', label: 'Rescue calculator' },
      { id: 'tiers', label: 'Tiers' },
      { id: 'coverage', label: 'What is covered' },
      { id: 'pacing', label: 'Pacing and limits' },
      { id: 'withdrawals', label: 'Withdrawals' },
      { id: 'statuses', label: 'Status messages' },
    ],
  },
  {
    title: 'Refunds',
    items: [{ id: 'queue', label: 'The refund queue' }],
  },
  {
    title: 'The pool',
    items: [
      { id: 'pool', label: 'Where the money comes from' },
      { id: 'verify', label: 'Check it yourself' },
    ],
  },
  {
    title: '$PARRY',
    items: [{ id: 'token', label: 'The token' }],
  },
  {
    title: 'Trading',
    items: [
      { id: 'terminal', label: 'The terminal' },
      { id: 'agent', label: 'Enable trading' },
      { id: 'fees', label: 'Fees' },
    ],
  },
  {
    title: 'Reference',
    items: [
      { id: 'api', label: 'Public API' },
      { id: 'glossary', label: 'Glossary' },
    ],
  },
  {
    title: 'Before you rely on it',
    items: [
      { id: 'risks', label: 'Risks and limits' },
      { id: 'faq', label: 'FAQ' },
    ],
  },
];

export const DOC_LINKS: DocLink[] = DOC_GROUPS.flatMap((g) => g.items);
