
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Prisma, UserRole } from "@prisma/client";

import { prisma } from "../../database/prisma";
import type { RegisterInput, LoginInput } from "./auth.schemas";

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must contain at least 32 characters");
}

const JWT_EXPIRES_IN = Number(process.env.JWT_EXPIRES_IN || 3600);

if (!Number.isSafeInteger(JWT_EXPIRES_IN) || JWT_EXPIRES_IN <= 0) {
  throw new Error("JWT_EXPIRES_IN must be a positive integer");
}

const SALT_ROUNDS = 12;

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

function createAccessToken(userId: string, role: UserRole) {
  return jwt.sign(
    { sub: userId, role },
    JWT_SECRET!,
    { expiresIn: JWT_EXPIRES_IN },
  );
}

export async function registerUser(input: RegisterInput) {
  const existingUser = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true },
  });

  if (existingUser) {
    throw new AuthError("Email is already registered", 409);
  }

  // bcrypt only processes up to 72 bytes.
  if (Buffer.byteLength(input.password, "utf8") > 72) {
    throw new AuthError("Password is too long", 400);
  }

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);

  try {
    const user = await prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
        role: UserRole.CUSTOMER,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });

    return {
      user,
      accessToken: createAccessToken(user.id, user.role),
    };
  } catch (error) {
    // Handles concurrent registrations with the same email.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new AuthError("Email is already registered", 409);
    }

    throw error;
  }
}

export async function loginUser(input: LoginInput) {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
  });

  // Use the same response for unknown emails and incorrect passwords.
  if (!user) {
    throw new AuthError("Invalid email or password", 401);
  }

  const passwordMatches = await bcrypt.compare(
    input.password,
    user.passwordHash,
  );

  if (!passwordMatches) {
    throw new AuthError("Invalid email or password", 401);
  }

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    },
    accessToken: createAccessToken(user.id, user.role),
  };
}
