// users.external_id of a child who has no phone: `child:<their users.id>`.
// Not a number: it can never be messaged or match an inbound message.
export const PHONELESS_PREFIX = 'child:';
export const isPhoneless = (externalId: string): boolean =>
  externalId.startsWith(PHONELESS_PREFIX);
