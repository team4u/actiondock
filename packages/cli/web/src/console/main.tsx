import { setNonce } from 'get-nonce';
import { createRoot } from 'react-dom/client';
import { UiLocaleProvider } from '../ui';
import '../style.css';
import { ConsoleApp } from './ConsoleApp';

const styleNonce = document.querySelector<HTMLMetaElement>('meta[name=actiondock-style-nonce]')?.content;
if (styleNonce) setNonce(styleNonce);
createRoot(document.getElementById('root')!).render(<UiLocaleProvider locale="zh-CN"><ConsoleApp /></UiLocaleProvider>);
