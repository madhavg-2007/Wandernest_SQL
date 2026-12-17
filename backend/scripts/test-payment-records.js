
const assert = require("node:assert/strict");

const {
  upsertPaymentRecord,
  upsertRefundRecord,
} = require("../services/paymentRecords");

function createFakeConnection() {
  const state = {
    payments: [],
    refunds: [],
    nextPaymentId: 1,
    nextRefundId: 1,
  };

  async function execute(sql, params = []) {
    const query = sql.replace(/\s+/g, " ").trim().toLowerCase();

    if (query.startsWith("select") && query.includes("from payments")) {
      let rows = [...state.payments];

      if (query.includes("provider_payment_id = ?")) {
        rows = rows.filter(
          (p) =>
            p.provider === params[0] &&
            p.provider_payment_id === params[1]
        );
      } else if (query.includes("provider_order_id = ?")) {
        rows = rows.filter(
          (p) =>
            String(p.booking_id ?? p.travel_booking_id) ===
              String(params[0]) &&
            p.provider === params[1] &&
            p.provider_order_id === params[2]
        );
      } else {
        rows = rows.filter(
          (p) =>
            String(p.booking_id ?? p.travel_booking_id) ===
              String(params[0]) &&
            p.provider === params[1]
        );
      }

      rows.sort((a, b) => b.payment_id - a.payment_id);

      return [
        rows.slice(0, 1).map((p) => ({ ...p })),
      ];
    }

    if (query.startsWith("insert into payments")) {
      const [
        booking_id,
        travel_booking_id,
        provider,
        provider_order_id,
        provider_payment_id,
        amount_paise,
        currency,
        payment_status,
        paid_at,
      ] = params;

      const row = {
        payment_id: state.nextPaymentId++,
        booking_id,
        travel_booking_id,
        provider,
        provider_order_id,
        provider_payment_id,
        amount_paise,
        currency,
        payment_status,
        paid_at,
      };

      state.payments.push(row);

      return [{ insertId: row.payment_id, affectedRows: 1 }];
    }

    if (query.startsWith("update payments set provider_order_id")) {
      const [
        orderId,
        providerPaymentId,
        paymentStatus,
        paidAt,
        paidAtValue,
        nextStatus,
        paymentId,
      ] = params;

      const row = state.payments.find(
        (p) => p.payment_id === paymentId
      );

      if (row) {
        row.provider_order_id ??= orderId;
        row.provider_payment_id ??= providerPaymentId;
        row.payment_status = paymentStatus;

        if (paidAt !== null) {
          row.paid_at ??= paidAtValue;
        } else if (
          ["captured", "partially_refunded", "refunded"].includes(nextStatus)
        ) {
          row.paid_at ??= new Date();
        }
      }

      return [{ affectedRows: row ? 1 : 0 }];
    }

    if (query.startsWith("select") && query.includes("from refunds")) {
      if (query.includes("sum(refund_amount_paise)")) {
        const paymentId = params[0];

        const total = state.refunds
          .filter(
            (r) =>
              r.payment_id === paymentId &&
              r.refund_status === "processed"
          )
          .reduce(
            (sum, r) => sum + Number(r.refund_amount_paise),
            0
          );

        return [[{ total_refunded: total }]];
      }

      const refundId = params[0];

      const rows = state.refunds.filter(
        (r) => r.provider_refund_id === refundId
      );

      return [
        rows.slice(0, 1).map((r) => ({ ...r })),
      ];
    }

    if (query.startsWith("insert into refunds")) {
      const [
        payment_id,
        provider_refund_id,
        refund_amount_paise,
        refund_status,
        reason,
        processed_at,
      ] = params;

      const row = {
        refund_id: state.nextRefundId++,
        payment_id,
        provider_refund_id,
        refund_amount_paise,
        refund_status,
        reason,
        processed_at,
      };

      state.refunds.push(row);

      return [{ insertId: row.refund_id, affectedRows: 1 }];
    }

    if (query.startsWith("update refunds set")) {
      const [
        status,
        reason,
        statusForDate,
        processedAt,
        refundId,
      ] = params;

      const row = state.refunds.find(
        (r) => r.refund_id === refundId
      );

      if (row) {
        row.refund_status = status;
        row.reason = reason ?? row.reason;

        if (statusForDate === "processed") {
          row.processed_at ??= processedAt ?? new Date();
        }
      }

      return [{ affectedRows: row ? 1 : 0 }];
    }

    if (query.startsWith("update payments set payment_status")) {
      const [status, paymentId] = params;

      const row = state.payments.find(
        (p) => p.payment_id === paymentId
      );

      if (row) {
        row.payment_status = status;
        row.paid_at ??= new Date();
      }

      return [{ affectedRows: row ? 1 : 0 }];
    }

    throw new Error(`Unexpected SQL in fake connection: ${query}`);
  }

  return { execute, state };
}

async function runTest(name, callback) {
  try {
    await callback();
    console.log(`PASS: ${name}`);
  } catch (error) {
    console.error(`FAIL: ${name}`);
    throw error;
  }
}

async function main() {
  await runTest("Multiple partial refunds aggregate correctly", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "101",
      providerOrderId: "order_101",
      providerPaymentId: "pay_101",
      amountPaise: 10000,
    };

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_1",
      refundAmountPaise: 3000,
      refundStatus: "processed",
    });

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_2",
      refundAmountPaise: 2000,
      refundStatus: "processed",
    });

    assert.equal(db.state.refunds.length, 2);
    assert.equal(db.state.payments[0].payment_status, "partially_refunded");
  });

  await runTest("Full cumulative refund marks payment refunded", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "102",
      providerOrderId: "order_102",
      providerPaymentId: "pay_102",
      amountPaise: 10000,
    };

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_3",
      refundAmountPaise: 4000,
      refundStatus: "processed",
    });

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_4",
      refundAmountPaise: 6000,
      refundStatus: "processed",
    });

    assert.equal(db.state.payments[0].payment_status, "refunded");
  });

  await runTest("Duplicate refund event does not double count", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "103",
      providerOrderId: "order_103",
      providerPaymentId: "pay_103",
      amountPaise: 10000,
      providerRefundId: "rfnd_duplicate",
      refundAmountPaise: 3000,
      refundStatus: "processed",
    };

    await upsertRefundRecord(db, input);
    await upsertRefundRecord(db, input);

    assert.equal(db.state.refunds.length, 1);
    assert.equal(db.state.payments[0].payment_status, "partially_refunded");
  });

  await runTest("Reusing refund ID for another payment is rejected", async () => {
    const db = createFakeConnection();

    await upsertRefundRecord(db, {
      bookingId: "104",
      providerOrderId: "order_104",
      providerPaymentId: "pay_104",
      amountPaise: 10000,
      providerRefundId: "rfnd_shared",
      refundAmountPaise: 2000,
      refundStatus: "processed",
    });

    await assert.rejects(
      upsertRefundRecord(db, {
        bookingId: "105",
        providerOrderId: "order_105",
        providerPaymentId: "pay_105",
        amountPaise: 10000,
        providerRefundId: "rfnd_shared",
        refundAmountPaise: 2000,
        refundStatus: "processed",
      }),
      /different payment/
    );
  });

  await runTest("Reusing refund ID with a different amount is rejected", async () => {
    const db = createFakeConnection();

    await upsertRefundRecord(db, {
      bookingId: "106",
      providerOrderId: "order_106",
      providerPaymentId: "pay_106",
      amountPaise: 10000,
      providerRefundId: "rfnd_amount",
      refundAmountPaise: 2000,
      refundStatus: "processed",
    });

    await assert.rejects(
      upsertRefundRecord(db, {
        bookingId: "106",
        providerOrderId: "order_106",
        providerPaymentId: "pay_106",
        amountPaise: 10000,
        providerRefundId: "rfnd_amount",
        refundAmountPaise: 3000,
        refundStatus: "processed",
      }),
      /refund amount does not match/
    );
  });

  await runTest("Cumulative refunds cannot exceed payment amount", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "107",
      providerOrderId: "order_107",
      providerPaymentId: "pay_107",
      amountPaise: 10000,
    };

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_over_1",
      refundAmountPaise: 6000,
      refundStatus: "processed",
    });

    await assert.rejects(
      upsertRefundRecord(db, {
        ...input,
        providerRefundId: "rfnd_over_2",
        refundAmountPaise: 5000,
        refundStatus: "processed",
      }),
      /exceed the original payment amount/
    );
  });

  await runTest("Stale pending refund cannot downgrade processed refund", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "108",
      providerOrderId: "order_108",
      providerPaymentId: "pay_108",
      amountPaise: 10000,
      providerRefundId: "rfnd_stale",
      refundAmountPaise: 2500,
    };

    await upsertRefundRecord(db, {
      ...input,
      refundStatus: "processed",
    });

    await upsertRefundRecord(db, {
      ...input,
      refundStatus: "pending",
    });

    assert.equal(db.state.refunds[0].refund_status, "processed");
    assert.equal(db.state.payments[0].payment_status, "partially_refunded");
  });

  await runTest("Stale captured payment event cannot downgrade refunded payment", async () => {
    const db = createFakeConnection();

    const input = {
      bookingId: "110",
      providerOrderId: "order_110",
      providerPaymentId: "pay_110",
      amountPaise: 10000,
    };

    await upsertPaymentRecord(db, {
      ...input,
      paymentStatus: "captured",
    });

    await upsertRefundRecord(db, {
      ...input,
      providerRefundId: "rfnd_full_110",
      refundAmountPaise: 10000,
      refundStatus: "processed",
    });

    await assert.rejects(
      upsertPaymentRecord(db, {
        ...input,
        paymentStatus: "captured",
      }),
      /Invalid payment status transition/
    );

    assert.equal(db.state.payments[0].payment_status, "refunded");
  });

  await runTest("Existing payment amount mismatch is rejected", async () => {
    const db = createFakeConnection();

    await upsertPaymentRecord(db, {
      bookingId: "109",
      providerOrderId: "order_109",
      providerPaymentId: "pay_109",
      amountPaise: 10000,
      currency: "INR",
      paymentStatus: "created",
    });

    await assert.rejects(
      upsertPaymentRecord(db, {
        bookingId: "109",
        providerOrderId: "order_109",
        providerPaymentId: "pay_109",
        amountPaise: 12000,
        currency: "INR",
        paymentStatus: "captured",
      }),
      /amount or currency does not match/
    );
  });

  console.log("\nALL PAYMENT RECORD REGRESSION TESTS PASSED");
}

main().catch((error) => {
  console.error("\nPAYMENT RECORD REGRESSION TESTS FAILED");
  console.error(error);
  process.exitCode = 1;
});
