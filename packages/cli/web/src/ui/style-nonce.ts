import { setNonce } from 'get-nonce';

const styleNonce = document.querySelector<HTMLMetaElement>('meta[name=actiondock-style-nonce]')?.content;
if (styleNonce) setNonce(styleNonce);
