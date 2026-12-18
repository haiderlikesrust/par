import { BRAND } from '@app/shared';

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
      { id: 'overview', label: `What ${BRAND.name} is` },
      { id: 'quick-start', label: 'Quick start' },
    ],
  },
  {
    title: 'Rescues and cover',
    items: [
      { id: 'rescues', label: 'How a rescue works' },
      { id: 'leverage', label: 'Leverage and cover' },
      { id: 'calculator', label: 'Rescue calculator' },
      { id: 'tiers', label: 'Tiers' },
      { id: 'coverage', label: 'What is covered' },
      { id: 'limits', label: 'Pool limits' },
      { id: 'withdrawals', label: 'Withdrawals and leverage' },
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
    title: BRAND.cashtag,
    items: [{ id: 'token', label: 'The token' }],
  },
  {
    title: 'Trading',
    items: [
      { id: 'terminal', label: 'The terminal' },
      { id: 'account', label: 'Your trading account' },
      { id: 'funds', label: 'Deposits and withdrawals' },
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
    title: 'Risks and questions',
    items: [
      { id: 'risks', label: 'Risks and limits' },
      { id: 'faq', label: 'FAQ' },
    ],
  },
];

export const DOC_LINKS: DocLink[] = DOC_GROUPS.flatMap((g) => g.items);
