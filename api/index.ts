import { createBackendServer } from '../server/app.ts';

const { server } = await createBackendServer();

export default server;
