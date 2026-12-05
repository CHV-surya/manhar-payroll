import { Prisma } from "../../src/generated/prisma/index.js";
import { prisma } from "../prisma.js";

const round2 = (value) =>
  Math.round((Number(value) + Number.EPSILON) * 100) / 100;

function computeEmployeeChain(
  records,
  initialPreviousOutstanding,
  startYear,
  startMonth,
  currentMonthAdjustment
) {
  let previousOutstanding = initialPreviousOutstanding;
  const updatedRecords = [];
  const changedRows = [];

  for (const record of records) {
    const additionalAdvance = Number(
      record.additionalAdvance ?? 0
    );

    const monthLess = Number(
      record.monthLess ?? 0
    );

    const ob = Number(
      record.ob ?? 0
    );

    const effectivePrevious =
      ob > 0 ? ob : previousOutstanding;

    const baseRemainingOutstanding = Math.max(
      0,
      effectivePrevious +
        additionalAdvance -
        monthLess
    );

    let remainingOutstanding = baseRemainingOutstanding;
    if (
      record.year === startYear &&
      record.month === startMonth
    ) {
      remainingOutstanding += currentMonthAdjustment;
    }

    if (
      round2(record.remainingOutstanding) !==
      round2(remainingOutstanding)
    ) {
      changedRows.push({
        id: record.id,
        remainingOutstanding,
      });
    }

    updatedRecords.push({
      year: record.year,
      month: record.month,
      previousOutstanding,
      additionalAdvance,
      monthLess,
      remainingOutstanding,
    });

    previousOutstanding = remainingOutstanding;
  }

  return { updatedRecords, changedRows };
}

async function batchUpdateRemainingOutstanding(
  db,
  changedRows
) {
  if (changedRows.length === 0) {
    return;
  }

  if (changedRows.length === 1) {
    const row = changedRows[0];
    await db.monthlyOutstanding.update({
      where: { id: row.id },
      data: {
        remainingOutstanding: row.remainingOutstanding,
      },
    });
    return;
  }

  const values = changedRows.map(
    (row) =>
      Prisma.sql`(${row.id}::text, ${row.remainingOutstanding}::numeric(12,2))`
  );

  await db.$executeRaw(Prisma.sql`
    UPDATE "MonthlyOutstanding" AS m
    SET "remainingOutstanding" = v."remainingOutstanding",
        "updatedAt" = NOW()
    FROM (VALUES ${Prisma.join(values)}) AS v("id", "remainingOutstanding")
    WHERE m."id" = v."id"
  `);
}

export async function recalculateOutstandingFromMonth(
  employeeId,
  startYear,
  startMonth,
  currentMonthAdjustment = 0,
  db = prisma
) {
  let previousYear = startYear;
  let previousMonth = startMonth - 1;

  if (previousMonth === 0) {
    previousMonth = 12;
    previousYear--;
  }

  const [records, previousRecord] = await Promise.all([
    db.monthlyOutstanding.findMany({
      where: {
        employeeId,
        OR: [
          {
            year: {
              gt: startYear,
            },
          },
          {
            year: startYear,
            month: {
              gte: startMonth,
            },
          },
        ],
      },
      select: {
        id: true,
        year: true,
        month: true,
        additionalAdvance: true,
        monthLess: true,
        ob: true,
        remainingOutstanding: true,
      },
      orderBy: [
        {
          year: "asc",
        },
        {
          month: "asc",
        },
      ],
    }),
    db.monthlyOutstanding.findUnique({
      where: {
        employeeId_year_month: {
          employeeId,
          year: previousYear,
          month: previousMonth,
        },
      },
      select: {
        remainingOutstanding: true,
      },
    }),
  ]);

  if (records.length === 0) {
    return [];
  }

  const previousOutstanding = Number(
    previousRecord?.remainingOutstanding ?? 0
  );

  const { updatedRecords, changedRows } =
    computeEmployeeChain(
      records,
      previousOutstanding,
      startYear,
      startMonth,
      currentMonthAdjustment
    );

  await batchUpdateRemainingOutstanding(db, changedRows);

  return updatedRecords;
}

export async function recalculateOutstandingBatch(
  employeeAdjustments,
  startYear,
  startMonth,
  db = prisma,
  preloadedPreviousMap = null
) {
  if (employeeAdjustments.length === 0) {
    return [];
  }

  const dedupedAdjustmentsMap = new Map();
  for (const item of employeeAdjustments) {
    dedupedAdjustmentsMap.set(item.employeeId, item);
  }
  const uniqueAdjustments = [
    ...dedupedAdjustmentsMap.values(),
  ];

  const uniqueIds = uniqueAdjustments.map(
    (item) => item.employeeId
  );

  let previousOutstandingMap = preloadedPreviousMap;

  let recordsPromise = db.monthlyOutstanding.findMany({
    where: {
      employeeId: {
        in: uniqueIds,
      },
      OR: [
        {
          year: {
            gt: startYear,
          },
        },
        {
          year: startYear,
          month: {
            gte: startMonth,
          },
        },
      ],
    },
    select: {
      id: true,
      employeeId: true,
      year: true,
      month: true,
      additionalAdvance: true,
      monthLess: true,
      ob: true,
      remainingOutstanding: true,
    },
    orderBy: [
      {
        employeeId: "asc",
      },
      {
        year: "asc",
      },
      {
        month: "asc",
      },
    ],
  });

  let allRecords;

  if (!previousOutstandingMap) {
    let previousYear = startYear;
    let previousMonth = startMonth - 1;
    if (previousMonth === 0) {
      previousMonth = 12;
      previousYear--;
    }

    const [fetchedRecords, previousRecords] =
      await Promise.all([
        recordsPromise,
        db.monthlyOutstanding.findMany({
          where: {
            year: previousYear,
            month: previousMonth,
            employeeId: {
              in: uniqueIds,
            },
          },
          select: {
            employeeId: true,
            remainingOutstanding: true,
          },
        }),
      ]);

    allRecords = fetchedRecords;
    previousOutstandingMap = new Map();
    for (const prev of previousRecords) {
      previousOutstandingMap.set(
        prev.employeeId,
        Number(prev.remainingOutstanding ?? 0)
      );
    }
  } else {
    allRecords = await recordsPromise;
  }

  const recordsByEmployee = new Map();
  for (const record of allRecords) {
    let list = recordsByEmployee.get(record.employeeId);
    if (!list) {
      list = [];
      recordsByEmployee.set(record.employeeId, list);
    }
    list.push(record);
  }

  const changedRowMap = new Map();
  const recalculatedEmployees = [];

  for (const {
    employeeId,
    currentMonthAdjustment,
  } of uniqueAdjustments) {
    const empRecords =
      recordsByEmployee.get(employeeId) || [];

    if (empRecords.length === 0) {
      recalculatedEmployees.push({
        employeeId,
        records: [],
      });
      continue;
    }

    const initialPrevious =
      previousOutstandingMap.get(employeeId) ?? 0;

    const { updatedRecords, changedRows } =
      computeEmployeeChain(
        empRecords,
        initialPrevious,
        startYear,
        startMonth,
        currentMonthAdjustment
      );

    for (const row of changedRows) {
      changedRowMap.set(row.id, row);
    }

    recalculatedEmployees.push({
      employeeId,
      records: updatedRecords,
    });
  }

  await batchUpdateRemainingOutstanding(
    db,
    [...changedRowMap.values()]
  );

  return recalculatedEmployees;
}