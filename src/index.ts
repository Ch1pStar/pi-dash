import './assets/styles/main.css';
import './assets/styles/service.css';
import { App } from './App';

declare global {
    interface Window {
        app: App;
    }
}

function main() {
    loadCSS('./bundle.css');

    const app = new App();
    app.init();

    window.app = app;
}

function loadCSS(url: string) {
    const css = document.createElement('link');

    css.setAttribute('rel', 'stylesheet');
    css.setAttribute('type', 'text/css');
    css.setAttribute('href', url);
    document.head.appendChild(css);
}

document.addEventListener('DOMContentLoaded', main);
