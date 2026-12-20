import { cache } from 'react';

// Share one eligibility instant across the components of a server request.
export const requestNow = cache(() => Date.now());
