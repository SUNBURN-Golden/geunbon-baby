export type AlertTargetType = 'model' | 'seller';
export type AlertStatus = 'success' | 'invalid' | 'target' | 'retry';
export type AlertSearch = { alert?: string | string[]; alert_seller?: string | string[] };
export const alertAnchor = (type: AlertTargetType, id: string) => `alert-${type}-${id}`;
const placeholderPrefix = 'ext-unresolved-';
export const isPlaceholderSeller = (id: string) => id.startsWith(placeholderPrefix) || /^ext-.*-unknown$/.test(id);
export const placeholderSellerSql = (id: string) => `(${id} GLOB '${placeholderPrefix}*' OR ${id} GLOB 'ext-*-unknown')`;

export function alertStatus(value: AlertSearch['alert']): AlertStatus | undefined {
  if (value === 'success' || value === 'invalid' || value === 'target' || value === 'retry') return value;
}
