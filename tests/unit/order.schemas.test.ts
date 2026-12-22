
import { describe, expect, it } from "vitest";
import { createOrderSchema } from "../../src/modules/orders/order.schemas";

const validOrder = {
  restaurantId: "550e8400-e29b-41d4-a716-446655440000",
  deliveryLat: 23.6739,
  deliveryLng: 86.9524,
  items: [
    { name: "Chicken Biryani", quantity: 2, unitPrice: 250.50 },
  ],
};

describe("createOrderSchema", () => {
  it("accepts a valid order", () => {
    expect(createOrderSchema.safeParse(validOrder).success).toBe(true);
  });

  it("accepts prices with two decimal places", () => {
    const result = createOrderSchema.safeParse(validOrder);
    expect(result.success).toBe(true);
  });

  it("accepts valid decimal prices affected by floating-point representation", () => {
    const input = {
      ...validOrder,
      items: [
        {
          name: "Test Item",
          quantity: 1,
          unitPrice: 250.1,
        },
      ],
    };

    expect(createOrderSchema.safeParse(input).success).toBe(true);
  });

  it("rejects prices with more than two decimal places", () => {
    const input = {
      ...validOrder,
      items: [
        { ...validOrder.items[0], unitPrice: 250.999 },
      ],
    };

    expect(createOrderSchema.safeParse(input).success).toBe(false);
  });

  it("rejects zero and negative prices", () => {
    for (const unitPrice of [0, -10]) {
      const input = {
        ...validOrder,
        items: [{ ...validOrder.items[0], unitPrice }],
      };

      expect(createOrderSchema.safeParse(input).success).toBe(false);
    }
  });

  it("rejects invalid quantities", () => {
    for (const quantity of [0, -1, 1.5, 51]) {
      const input = {
        ...validOrder,
        items: [{ ...validOrder.items[0], quantity }],
      };

      expect(createOrderSchema.safeParse(input).success).toBe(false);
    }
  });

  it("rejects invalid delivery coordinates", () => {
    expect(
      createOrderSchema.safeParse({
        ...validOrder,
        deliveryLat: 91,
      }).success,
    ).toBe(false);

    expect(
      createOrderSchema.safeParse({
        ...validOrder,
        deliveryLng: 181,
      }).success,
    ).toBe(false);
  });

  it("rejects empty item names", () => {
    const input = {
      ...validOrder,
      items: [{ ...validOrder.items[0], name: "   " }],
    };

    expect(createOrderSchema.safeParse(input).success).toBe(false);
  });

  it("rejects an empty items array", () => {
    expect(
      createOrderSchema.safeParse({
        ...validOrder,
        items: [],
      }).success,
    ).toBe(false);
  });

  it("rejects unexpected fields", () => {
    expect(
      createOrderSchema.safeParse({
        ...validOrder,
        unexpected: true,
      }).success,
    ).toBe(false);
  });
});
