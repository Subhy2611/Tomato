
import "dotenv/config";
import app from "./app";

const PORT = Number(process.env.PORT) || 3000;

const server = app.listen(PORT, () => {
  console.log(`Tomato Live API running on port ${PORT}`);
});

export default server;
