// Vue application entry retained from the upstream Vue/Vite project.
import { createApp } from 'vue'
import App from './App.vue'
import './styles/index.css'

// Entry and dynamic-chunk reload recovery lives in public/theme-init.js so it
// runs before the hashed module entry script loads.
createApp(App).mount('#app')
