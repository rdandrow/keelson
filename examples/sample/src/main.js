// Starts the server. PORT defaults to 3000.
import { createApp } from "./server.js";

const port = Number(process.env.PORT ?? 3000);
createApp().listen(port, () => {
  console.log(`keelson-sample listening on port ${port}`);
});
