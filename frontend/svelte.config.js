import adapter from '@sveltejs/adapter-static';

/** @type {import('@sveltejs/kit').Config} */
const config = {
	kit: {
		// Every page is prerendered, so any static host can serve `build/`.
		adapter: adapter(),
		// Set BASE_PATH to host the site under a path, such as `/bastion`.
		paths: { base: process.env.BASE_PATH ?? '' }
	}
};

export default config;
