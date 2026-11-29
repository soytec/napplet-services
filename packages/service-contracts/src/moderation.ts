import { nip19 } from 'nostr-tools';
import { z } from 'zod';

const hexPattern = /^[a-f0-9]{64}$/;
const hex = z.string().regex(hexPattern);

export const ruleTypes = ['pubkey', 'address', 'event', 'hash'] as const;
export type RuleType = (typeof ruleTypes)[number];

export function normalizeTarget(type: RuleType, input: string) {
  let target = (/^(?:nostr:)?(?:35129|15129):/.test(input) ? input : input.trim()).replace(
    /^nostr:/,
    '',
  );
  if (type === 'pubkey' && target.startsWith('npub1')) {
    const value = nip19.decode(target);
    if (value.type !== 'npub') throw new Error('Expected an npub.');
    target = value.data;
  }
  if (type === 'address' && target.startsWith('naddr1')) {
    const value = nip19.decode(target);
    if (value.type !== 'naddr') throw new Error('Expected a napplet naddr.');
    target = `${value.data.kind}:${value.data.pubkey}:${value.data.identifier}`;
  }
  if (type === 'event' && /^(note|nevent)1/.test(target)) {
    const value = nip19.decode(target);
    if (value.type !== 'note' && value.type !== 'nevent') throw new Error('Expected an event.');
    target = value.type === 'note' ? value.data : value.data.id;
  }
  if (
    type === 'address'
      ? !/^(?:35129:[a-f0-9]{64}:[^\u0000-\u001f\u007f]{0,256}|15129:[a-f0-9]{64}:)$/.test(target)
      : !hexPattern.test(target)
  )
    throw new Error(
      type === 'address'
        ? 'Enter a napplet naddr or 35129:pubkey:identifier.'
        : 'Enter a valid public identifier or lowercase SHA-256 hash.',
    );
  return target;
}

export const moderationRuleSchema = z.object({
  type: z.enum(ruleTypes),
  target: z.string().max(400),
  reason: z.string().max(300),
  actor: hex,
  at: z.number().int().nonnegative(),
});

export type ModerationRule = z.infer<typeof moderationRuleSchema>;

export const featuredRuleSchema = z.object({
  type: z.enum(['address', 'event']),
  target: z.string().max(400),
  reason: z.string().max(300),
  actor: hex,
  at: z.number().int().nonnegative(),
});

export type FeaturedRule = z.infer<typeof featuredRuleSchema>;

export const moderationAuditSchema = z.object({
  action: z.enum([
    'block',
    'unblock',
    'feature',
    'unfeature',
    'add-admin',
    'remove-admin',
    'allow-backend-creator',
    'remove-backend-creator',
  ]),
  type: z.enum([...ruleTypes, 'admin', 'backend-creator']),
  target: z.string().max(400),
  reason: z.string().max(300),
  actor: hex,
  at: z.number().int().nonnegative(),
});

export type ModerationAudit = z.infer<typeof moderationAuditSchema>;

export type ModerationAction =
  | { action: 'block' | 'unblock'; type: RuleType; target: string; reason?: string }
  | { action: 'feature' | 'unfeature'; type: 'address' | 'event'; target: string; reason?: string }
  | {
      action:
        | 'add-admin'
        | 'remove-admin'
        | 'allow-backend-creator'
        | 'remove-backend-creator';
      target: string;
      reason?: string;
    };

export type AdminEntry = {
  id: string;
  pubkey: string;
  title: string;
  address: string | null;
  hashes: { hash: string; label: string }[];
};

export type AdminCatalog = {
  entries: AdminEntry[];
  profiles: { pubkey: string; name: string }[];
  limit: number;
};

export type AdminState = {
  revision: number;
  rules: ModerationRule[];
  featured: FeaturedRule[];
  audit: ModerationAudit[];
  admins: string[];
  recoveryAdmins: string[];
  backendCreators: string[];
  configuredBackendCreators: string[];
  backendHosting: boolean;
  catalog: AdminCatalog;
};

export type Entity = RuleType | 'admin' | 'backend';
export type TargetChoice = { target: string; label: string; search: string };

export function adminTarget(type: RuleType, value: string) {
  let input = value;
  if (/^https?:\/\//.test(input.trim())) {
    const url = new URL(input.trim());
    const paths: Record<RuleType, RegExp> = {
      address: /^\/n\/([^/]+)(?:\/play)?\/?$/,
      pubkey: /^\/p\/([^/]+)\/?$/,
      event: /^\/r\/([^/]+)(?:\/play)?\/?$/,
      hash: /^\/([a-f0-9]{64})(?:\.[a-z0-9]+)?$/i,
    };
    const match = url.pathname.match(paths[type]);
    if (!match) throw new Error('Use the public identifier for this section.');
    input = decodeURIComponent(match[1]);
  }
  if (/^[a-f0-9]{64}$/i.test(input.trim())) input = input.trim().toLowerCase();
  return normalizeTarget(type, input);
}

export function targetChoices(state: AdminState, entity: Entity): TargetChoice[] {
  const type = entity === 'admin' || entity === 'backend' ? 'pubkey' : entity;
  const names = new Map(state.catalog.profiles.map((p) => [p.pubkey, p.name]));
  const choices = new Map<string, TargetChoice>();
  function add(target: string, label: string, extra = '') {
    if (choices.has(target)) return;
    let encoded = '';
    try {
      if (type === 'pubkey') encoded = nip19.npubEncode(target);
      if (type === 'event')
        encoded = `${nip19.noteEncode(target)} ${nip19.neventEncode({ id: target })}`;
      if (type === 'address') {
        const [kind, pubkey, ...d] = target.split(':');
        encoded = nip19.naddrEncode({ kind: Number(kind), pubkey, identifier: d.join(':') });
      }
    } catch {}
    choices.set(target, {
      target,
      label,
      search: `${label} ${target} ${encoded} ${extra}`.toLowerCase(),
    });
  }
  for (const entry of state.catalog.entries) {
    if (type === 'address' && entry.address)
      add(
        entry.address,
        entry.title,
        `${entry.pubkey} ${nip19.npubEncode(entry.pubkey)} ${names.get(entry.pubkey) ?? ''}`,
      );
    if (type === 'event')
      add(
        entry.id,
        entry.title,
        `${entry.pubkey} ${nip19.npubEncode(entry.pubkey)} ${names.get(entry.pubkey) ?? ''}`,
      );
    if (type === 'pubkey')
      add(entry.pubkey, names.get(entry.pubkey) || `Creator of ${entry.title}`, entry.title);
    if (type === 'hash')
      for (const file of entry.hashes) add(file.hash, `${entry.title} · ${file.label}`);
  }
  if (type === 'pubkey')
    for (const profile of state.catalog.profiles) add(profile.pubkey, profile.name);
  if (entity === 'admin')
    for (const key of state.admins) add(key, names.get(key) || 'Administrator');
  if (entity === 'backend')
    for (const key of state.backendCreators) add(key, names.get(key) || 'Backend creator');
  for (const rule of [...state.rules, ...state.featured])
    if (rule.type === type)
      add(rule.target, names.get(rule.target) || 'Saved identifier', rule.reason);
  return [...choices.values()];
}
