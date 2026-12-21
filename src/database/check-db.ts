
import { prisma } from "./prisma";

async function checkDatabase() {
  try {
    const result = await prisma.$queryRaw<
      Array<{
        database: string;
        postgis_version: string;
      }>
    >`
      SELECT
        current_database() AS database,
        PostGIS_Version() AS postgis_version
    `;

    console.log("Database connection successful!");
    console.log(result[0]);
  } catch (error) {
    console.error("Database connection failed:", error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

checkDatabase();
