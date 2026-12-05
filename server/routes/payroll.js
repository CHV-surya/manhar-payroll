import express from "express";
import { Prisma } from "../../src/generated/prisma/index.js";
import { prisma } from "../prisma.js";
import {
  recalculateOutstandingBatch,
} from "../services/recalculateOutstanding.js";

const router = express.Router();

function isMonthlyOutstandingUniqueConflict(error) {
  if (!error || error.code !== "P2002") {
    return false;
  }

  const normalizeField = (field) =>
    String(field).replace(/"/g, "").trim();

  const hasExactFields = (fields) => {
    if (!Array.isArray(fields)) {
      return false;
    }
    const normalized = new Set(fields.map(normalizeField));
    return (
      normalized.size === 3 &&
      normalized.has("employeeId") &&
      normalized.has("year") &&
      normalized.has("month")
    );
  };

  const target = error.meta?.target;
  if (hasExactFields(target)) {
    return true;
  }

  if (
    typeof target === "string" &&
    (target.includes("MonthlyOutstanding_employeeId_year_month_key") ||
      (target.includes("employeeId") &&
        target.includes("year") &&
        target.includes("month")))
  ) {
    return true;
  }

  const adapterFields =
    error.meta?.driverAdapterError?.cause?.constraint?.fields;
  if (hasExactFields(adapterFields)) {
    return true;
  }

  return false;
}

async function syncEmployeesBatch(tx, validEmployees) {
  if (validEmployees.length === 0) {
    return;
  }

  const dedupedEmployees = new Map();
  for (const emp of validEmployees) {
    dedupedEmployees.set(emp.id, emp.name);
  }

  const uniqueIds = [...dedupedEmployees.keys()];

  const existingEmployees = await tx.employee.findMany({
    where: {
      id: {
        in: uniqueIds,
      },
    },
    select: {
      id: true,
      name: true,
    },
  });

  const existingNameMap = new Map();
  for (const emp of existingEmployees) {
    existingNameMap.set(emp.id, emp.name);
  }

  const employeesToCreate = [];
  const employeesToUpdate = [];

  for (const [id, name] of dedupedEmployees.entries()) {
    const existingName = existingNameMap.get(id);
    if (existingName === undefined) {
      employeesToCreate.push({ id, name });
    } else if (existingName !== name) {
      employeesToUpdate.push({ id, name });
    }
  }

  if (employeesToCreate.length > 0) {
    await tx.employee.createMany({
      data: employeesToCreate,
      skipDuplicates: true,
    });
  }

  if (employeesToUpdate.length === 1) {
    const emp = employeesToUpdate[0];
    await tx.employee.update({
      where: { id: emp.id },
      data: { name: emp.name },
    });
  } else if (employeesToUpdate.length > 1) {
    const values = employeesToUpdate.map(
      (emp) => Prisma.sql`(${emp.id}::text, ${emp.name}::text)`
    );

    await tx.$executeRaw(Prisma.sql`
      UPDATE "Employee" AS e
      SET "name" = v."name",
          "updatedAt" = NOW()
      FROM (VALUES ${Prisma.join(values)}) AS v("id", "name")
      WHERE e."id" = v."id"
    `);
  }
}

async function batchUpdateMonthlyRecords(tx, recordsToUpdate) {
  if (recordsToUpdate.length === 0) {
    return;
  }

  if (recordsToUpdate.length === 1) {
    const rec = recordsToUpdate[0];
    await tx.monthlyOutstanding.update({
      where: { id: rec.id },
      data: {
        salary: rec.salary,
        additionalAdvance: rec.additionalAdvance,
        monthLess: rec.monthLess,
        remainingOutstanding: rec.remainingOutstanding,
        laborHoliday: rec.laborHoliday,
        ob: rec.ob,
      },
    });
    return;
  }

  const values = recordsToUpdate.map(
    (rec) => Prisma.sql`(
      ${rec.id}::text,
      ${rec.salary}::numeric(12,2),
      ${rec.additionalAdvance}::numeric(12,2),
      ${rec.monthLess}::numeric(12,2),
      ${rec.remainingOutstanding}::numeric(12,2),
      ${rec.laborHoliday}::integer,
      ${rec.ob}::numeric(12,2)
    )`
  );

  await tx.$executeRaw(Prisma.sql`
    UPDATE "MonthlyOutstanding" AS m
    SET "salary" = v."salary",
        "additionalAdvance" = v."additionalAdvance",
        "monthLess" = v."monthLess",
        "remainingOutstanding" = v."remainingOutstanding",
        "laborHoliday" = v."laborHoliday",
        "ob" = v."ob",
        "updatedAt" = NOW()
    FROM (VALUES ${Prisma.join(values)}) AS v(
      "id",
      "salary",
      "additionalAdvance",
      "monthLess",
      "remainingOutstanding",
      "laborHoliday",
      "ob"
    )
    WHERE m."id" = v."id"
  `);
}

router.post("/month", async (req, res) => {
  try {
    const { year, month, employees } = req.body;

    if (!year || !month || !Array.isArray(employees)) {
      return res.status(400).json({
        success: false,
        message: "year, month and employees are required.",
      });
    }

    const numericYear = Number(year);
    const numericMonth = Number(month);

    if (
      !numericYear ||
      !numericMonth ||
      numericMonth < 1 ||
      numericMonth > 12
    ) {
      return res.status(400).json({
        success: false,
        message: "Month must be between 1 and 12.",
      });
    }

    const uploadedIds = new Set(
      employees
        .map((employee) =>
          String(employee.id ?? "").trim()
        )
        .filter(Boolean)
    );

    const replaceExisting =
      req.body.replaceExisting === true;

    /*
     * Determine previous month.
     *
     * September 2026 -> August 2026
     * January 2027   -> December 2026
     */
    const previousMonth =
      numericMonth === 1 ? 12 : numericMonth - 1;
    const previousYear =
      numericMonth === 1 ? numericYear - 1 : numericYear;

    const normalizedEmployeesMap = new Map();
    for (const employee of employees) {
      const id = String(employee.id ?? "").trim();
      const name = String(employee.name ?? "").trim();

      if (!id || !name) {
        continue;
      }

      normalizedEmployeesMap.set(id, {
        id,
        name,
        salary: Number(employee.salary) || 0,
        additionalAdvance: Number(employee.additionalAdvance) || 0,
        monthLess: Number(employee.monthLess) || 0,
        laborHoliday: Math.trunc(Number(employee.laborHoliday) || 0),
        ob: Number(employee.ob) || 0,
        finalSalary: Number(employee.finalSalary) || 0,
      });
    }

    const validEmployees = [...normalizedEmployeesMap.values()];
    const uniqueIds = validEmployees.map((emp) => emp.id);

    const txResult = await prisma.$transaction(
      async (tx) => {
        // Check whether this month already has payroll records inside the transaction
        const existingMonthRecords =
          await tx.monthlyOutstanding.findMany({
            where: {
              year: numericYear,
              month: numericMonth,
            },
            select: {
              id: true,
              employeeId: true,
              employee: {
                select: {
                  name: true,
                },
              },
            },
          });

        const monthAlreadyExists =
          existingMonthRecords.length > 0;

        const missingEmployees = existingMonthRecords
          .filter(
            (record) =>
              !uploadedIds.has(record.employeeId)
          )
          .map((record) => ({
            id: record.employeeId,
            name: record.employee.name,
          }));

        if (monthAlreadyExists && !replaceExisting) {
          return {
            conflict: {
              success: false,
              requiresConfirmation: true,
              message:
                `Payroll for ${numericYear}-${String(numericMonth).padStart(2, "0")} already exists.`,
              missingEmployees,
              existingEmployees:
                existingMonthRecords.map((record) => ({
                  id: record.employeeId,
                  name: record.employee.name,
                })),
            },
          };
        }

        if (validEmployees.length === 0) {
          return {
            employees: [],
            missingEmployees,
            monthAlreadyExists,
          };
        }

        const existingMonthIdMap = new Map();
        for (const rec of existingMonthRecords) {
          existingMonthIdMap.set(rec.employeeId, rec.id);
        }

        await syncEmployeesBatch(tx, validEmployees);

        const previousRecords =
          await tx.monthlyOutstanding.findMany({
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
          });

        const previousOutstandingMap = new Map();
        for (const prev of previousRecords) {
          previousOutstandingMap.set(
            prev.employeeId,
            Number(prev.remainingOutstanding ?? 0)
          );
        }

        const recordsToCreate = [];
        const recordsToUpdate = [];
        const pendingResults = [];

        for (const emp of validEmployees) {
          const previousOutstanding =
            previousOutstandingMap.get(emp.id) ?? 0;

          const effectivePreviousOutstanding =
            emp.ob > 0 ? emp.ob : previousOutstanding;

          const storedOb =
            emp.ob > 0 && emp.ob !== previousOutstanding
              ? emp.ob
              : 0;

          const baseRemainingOutstanding = Math.max(
            0,
            effectivePreviousOutstanding +
              emp.additionalAdvance -
              emp.monthLess
          );

          const remainingOutstanding =
            emp.finalSalary < 0
              ? baseRemainingOutstanding + Math.abs(emp.finalSalary)
              : baseRemainingOutstanding;

          const existingId = existingMonthIdMap.get(emp.id);

          if (existingId) {
            recordsToUpdate.push({
              id: existingId,
              employeeId: emp.id,
              salary: emp.salary,
              additionalAdvance: emp.additionalAdvance,
              monthLess: emp.monthLess,
              remainingOutstanding,
              laborHoliday: emp.laborHoliday,
              ob: storedOb,
            });
          } else {
            recordsToCreate.push({
              employeeId: emp.id,
              year: numericYear,
              month: numericMonth,
              salary: emp.salary,
              additionalAdvance: emp.additionalAdvance,
              monthLess: emp.monthLess,
              remainingOutstanding,
              laborHoliday: emp.laborHoliday,
              ob: storedOb,
            });
          }

          pendingResults.push({
            employeeId: emp.id,
            name: emp.name,
            salary: emp.salary,
            previousOutstanding,
            additionalAdvance: emp.additionalAdvance,
            monthLess: emp.monthLess,
            remainingOutstanding,
            laborHoliday: emp.laborHoliday,
            ob: storedOb,
            recordId: existingId ?? null,
          });
        }

        const createdIdMap = new Map();
        if (recordsToCreate.length > 0) {
          const createdRecords =
            await tx.monthlyOutstanding.createManyAndReturn({
              data: recordsToCreate,
              select: {
                id: true,
                employeeId: true,
              },
            });

          for (const created of createdRecords) {
            createdIdMap.set(created.employeeId, created.id);
          }
        }

        if (recordsToUpdate.length > 0) {
          await batchUpdateMonthlyRecords(tx, recordsToUpdate);
        }

        for (const item of pendingResults) {
          if (!item.recordId) {
            item.recordId =
              createdIdMap.get(item.employeeId) ?? null;
          }
        }

        return {
          employees: pendingResults,
          missingEmployees,
          monthAlreadyExists,
        };
      },
      { timeout: 30000 }
    );

    if (txResult.conflict) {
      return res.status(409).json(txResult.conflict);
    }

    return res.json({
      success: true,
      message: "Monthly payroll saved successfully.",
      employees: txResult.employees,
      missingEmployees: txResult.missingEmployees,
      monthAlreadyExists: txResult.monthAlreadyExists,
    });
  } catch (error) {
    if (isMonthlyOutstandingUniqueConflict(error)) {
      const reqYear = Number(req.body?.year);
      const reqMonth = Number(req.body?.month);
      let existingMonthRecords = [];

      if (
        reqYear &&
        reqMonth >= 1 &&
        reqMonth <= 12
      ) {
        try {
          existingMonthRecords =
            await prisma.monthlyOutstanding.findMany({
              where: {
                year: reqYear,
                month: reqMonth,
              },
              select: {
                employeeId: true,
                employee: {
                  select: {
                    name: true,
                  },
                },
              },
            });
        } catch {
          existingMonthRecords = [];
        }
      }

      const uploadedIdSet = new Set(
        Array.isArray(req.body?.employees)
          ? req.body.employees
              .map((employee) =>
                String(employee?.id ?? "").trim()
              )
              .filter(Boolean)
          : []
      );

      const missingEmployees = existingMonthRecords
        .filter(
          (record) => !uploadedIdSet.has(record.employeeId)
        )
        .map((record) => ({
          id: record.employeeId,
          name: record.employee.name,
        }));

      return res.status(409).json({
        success: false,
        requiresConfirmation: true,
        message: `Payroll for ${reqYear}-${String(reqMonth).padStart(2, "0")} already exists.`,
        missingEmployees,
        existingEmployees: existingMonthRecords.map(
          (record) => ({
            id: record.employeeId,
            name: record.employee.name,
          })
        ),
      });
    }

    console.error("Payroll save error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to save monthly payroll.",
    });
  }
});

router.post("/month/replace", async (req, res) => {
  try {
    const {
      year,
      month,
      employees,
      deleteMissing = false,
    } = req.body;

    if (
      !year ||
      !month ||
      !Array.isArray(employees)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "year, month and employees are required.",
      });
    }

    if (month < 1 || month > 12) {
      return res.status(400).json({
        success: false,
        message:
          "Month must be between 1 and 12.",
      });
    }

    const numericYear = Number(year);
    const numericMonth = Number(month);
    const previousMonth =
      numericMonth === 1 ? 12 : numericMonth - 1;
    const previousYear =
      numericMonth === 1 ? numericYear - 1 : numericYear;

    const normalizedEmployeesMap = new Map();
    const recalcAdjustmentsMap = new Map();

    for (const employee of employees) {
      const id = String(employee.id ?? "").trim();
      const name = String(employee.name ?? "").trim();
      const finalSalary = Number(employee.finalSalary) || 0;
      const currentMonthAdjustment =
        finalSalary < 0 ? Math.abs(finalSalary) : 0;

      if (id) {
        recalcAdjustmentsMap.set(id, {
          employeeId: id,
          currentMonthAdjustment,
        });
      }

      if (!id || !name) {
        continue;
      }

      normalizedEmployeesMap.set(id, {
        id,
        name,
        salary: Number(employee.salary) || 0,
        additionalAdvance:
          Number(employee.additionalAdvance) || 0,
        monthLess: Number(employee.monthLess) || 0,
        laborHoliday: Math.trunc(Number(employee.laborHoliday) || 0),
        ob: Number(employee.ob) || 0,
        finalSalary,
      });
    }

    const validEmployees = [...normalizedEmployeesMap.values()];
    const allRecalcAdjustments = [...recalcAdjustmentsMap.values()];
    const allUploadedIds = allRecalcAdjustments.map(
      (item) => item.employeeId
    );
    const uploadedIdSet = new Set(
      employees
        .map((employee) =>
          String(employee.id ?? "").trim()
        )
        .filter(Boolean)
    );

    const { missingIds, recalculatedEmployees } =
      await prisma.$transaction(
        async (tx) => {
          /*
           * Get the employees currently stored
           * for this exact month.
           */
          const existingMonthRecords =
            await tx.monthlyOutstanding.findMany({
              where: {
                year: numericYear,
                month: numericMonth,
              },
              select: {
                id: true,
                employeeId: true,
              },
            });

          const existingMonthMap = new Map();
          for (const record of existingMonthRecords) {
            existingMonthMap.set(
              record.employeeId,
              record.id
            );
          }

          /*
           * Employees that existed in this month
           * but are not present in the new upload.
           */
          const missing = [...existingMonthMap.keys()].filter(
            (id) => !uploadedIdSet.has(id)
          );

          await syncEmployeesBatch(tx, validEmployees);

          const previousRecords =
            allUploadedIds.length > 0
              ? await tx.monthlyOutstanding.findMany({
                  where: {
                    year: previousYear,
                    month: previousMonth,
                    employeeId: {
                      in: allUploadedIds,
                    },
                  },
                  select: {
                    employeeId: true,
                    remainingOutstanding: true,
                  },
                })
              : [];

          const previousOutstandingMap = new Map();
          for (const prev of previousRecords) {
            previousOutstandingMap.set(
              prev.employeeId,
              Number(prev.remainingOutstanding ?? 0)
            );
          }

          const recordsToCreate = [];
          const recordsToUpdate = [];

          for (const emp of validEmployees) {
            const previousOutstanding =
              previousOutstandingMap.get(emp.id) ?? 0;

            const effectivePreviousOutstanding =
              emp.ob > 0 ? emp.ob : previousOutstanding;

            const storedOb =
              emp.ob > 0 && emp.ob !== previousOutstanding
                ? emp.ob
                : 0;

            const baseRemainingOutstanding = Math.max(
              0,
              effectivePreviousOutstanding +
                emp.additionalAdvance -
                emp.monthLess
            );

            const remainingOutstanding =
              emp.finalSalary < 0
                ? baseRemainingOutstanding +
                  Math.abs(emp.finalSalary)
                : baseRemainingOutstanding;

            const existingId = existingMonthMap.get(emp.id);

            if (existingId) {
              recordsToUpdate.push({
                id: existingId,
                salary: emp.salary,
                additionalAdvance: emp.additionalAdvance,
                monthLess: emp.monthLess,
                remainingOutstanding,
                laborHoliday: emp.laborHoliday,
                ob: storedOb,
              });
            } else {
              recordsToCreate.push({
                employeeId: emp.id,
                year: numericYear,
                month: numericMonth,
                salary: emp.salary,
                additionalAdvance: emp.additionalAdvance,
                monthLess: emp.monthLess,
                remainingOutstanding,
                laborHoliday: emp.laborHoliday,
                ob: storedOb,
              });
            }
          }

          if (recordsToCreate.length > 0) {
            await tx.monthlyOutstanding.createMany({
              data: recordsToCreate,
            });
          }

          if (recordsToUpdate.length > 0) {
            await batchUpdateMonthlyRecords(
              tx,
              recordsToUpdate
            );
          }

          /*
           * If user selected:
           * Replace & Delete Missing
           * remove the missing employees' records from this month onward.
           */
          if (deleteMissing && missing.length > 0) {
            await tx.monthlyOutstanding.deleteMany({
              where: {
                employeeId: {
                  in: missing,
                },
                OR: [
                  {
                    year: {
                      gt: numericYear,
                    },
                  },
                  {
                    year: numericYear,
                    month: {
                      gte: numericMonth,
                    },
                  },
                ],
              },
            });
          }

          /*
           * Recalculate employees included in the new upload
           * in one batched pass without re-fetching previous month
           * or re-updating unchanged startMonth rows.
           */
          const recalculated =
            await recalculateOutstandingBatch(
              allRecalcAdjustments,
              numericYear,
              numericMonth,
              tx,
              previousOutstandingMap
            );

          return {
            missingIds: missing,
            recalculatedEmployees: recalculated,
          };
        },
        { timeout: 30000 }
      );

    return res.json({
      success: true,
      message: deleteMissing
        ? "Payroll replaced and missing employees deleted successfully."
        : "Payroll updated successfully.",
      year,
      month,
      deletedEmployees: deleteMissing ? missingIds : [],
      recalculatedEmployees,
    });
  } catch (error) {
    console.error(
      "Payroll replacement error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Failed to replace monthly payroll.",
    });
  }
});
router.get("/month", async (req, res) => {
  try {
    const year = Number(req.query.year);
    const month = Number(req.query.month);

    if (!year || !month || month < 1 || month > 12) {
      return res.status(400).json({
        success: false,
        message: "Valid year and month are required.",
      });
    }

    // Determine previous month
    const previousMonth =
      month === 1 ? 12 : month - 1;

    const previousYear =
      month === 1 ? year - 1 : year;

    // Determine next month (for eye-icon lookup)
    const nextMonth =
      month === 12 ? 1 : month + 1;

    const nextYear =
      month === 12 ? year + 1 : year;

    // Fetch current, previous, and next month records concurrently
    const [records, previousMonthRecords, nextMonthRecords] =
      await Promise.all([
        prisma.monthlyOutstanding.findMany({
          where: {
            year,
            month,
          },
          select: {
            employeeId: true,
            salary: true,
            additionalAdvance: true,
            monthLess: true,
            laborHoliday: true,
            ob: true,
            remainingOutstanding: true,
            employee: {
              select: {
                name: true,
              },
            },
          },
          orderBy: {
            employeeId: "asc",
          },
        }),
        prisma.monthlyOutstanding.findMany({
          where: {
            year: previousYear,
            month: previousMonth,
          },
          select: {
            employeeId: true,
            remainingOutstanding: true,
            additionalAdvance: true,
            ob: true,
            monthLess: true,
          },
        }),
        prisma.monthlyOutstanding.findMany({
          where: {
            year: nextYear,
            month: nextMonth,
          },
          select: {
            employeeId: true,
            remainingOutstanding: true,
          },
        }),
      ]);

    if (records.length === 0) {
      return res.json({
        success: true,
        year,
        month,
        employees: [],
      });
    }

    // Build lookup Maps keyed by employeeId
    const previousMonthMap = new Map();
    for (const prev of previousMonthRecords) {
      previousMonthMap.set(prev.employeeId, prev);
    }

    const nextMonthMap = new Map();
    for (const nmr of nextMonthRecords) {
      nextMonthMap.set(
        nmr.employeeId,
        Number(nmr.remainingOutstanding)
      );
    }

    const employees = records.map((record) => {
      const previousRecord = previousMonthMap.get(
        record.employeeId
      );

      const previousOutstanding = Number(
        previousRecord?.remainingOutstanding ?? 0
      );

      return {
        employeeId: record.employeeId,
        name: record.employee.name,

        salary: Number(record.salary),

        additionalAdvance: Number(record.additionalAdvance),

        monthLess: Number(record.monthLess),

        laborHoliday: Number(record.laborHoliday),

        ob: Number(record.ob),

        previousOutstanding,

        previousAdditionalAdvance: Number(
          previousRecord?.additionalAdvance ?? 0
        ),

        previousOb: Number(previousRecord?.ob ?? 0),

        previousMonthLess: Number(
          previousRecord?.monthLess ?? 0
        ),

        remainingOutstanding: Number(
          record.remainingOutstanding
        ),

        nextMonthRemainingOutstanding: nextMonthMap.has(
          record.employeeId
        )
          ? nextMonthMap.get(record.employeeId)
          : null,
      };
    });

    return res.json({
      success: true,
      year,
      month,
      employees,
    });

  } catch (error) {
    console.error("Payroll fetch error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch monthly payroll.",
    });
  }
});

/*
 * GET /month/salary-prefill
 *
 * Returns the previous month's salary for every employee.
 * Used by the template download and PayrollEditor prefill.
 *
 * New employees (no previous record) get salary = 0.
 * Employee ID is always the key — never name.
 */
router.get("/month/salary-prefill", async (req, res) => {
  try {
    const year = Number(req.query.year);
    const month = Number(req.query.month);

    if (!year || !month || month < 1 || month > 12) {
      return res.status(400).json({
        success: false,
        message: "Valid year and month are required.",
      });
    }

    /*
     * Determine previous month.
     *
     * October 2026  -> September 2026
     * January 2027  -> December 2026
     */
    const previousMonth = month === 1 ? 12 : month - 1;
    const previousYear = month === 1 ? year - 1 : year;

    /*
     * Find all records for the previous month.
     */
    const previousRecords =
      await prisma.monthlyOutstanding.findMany({
        where: {
          year: previousYear,
          month: previousMonth,
        },
        select: {
          employeeId: true,
          salary: true,
          remainingOutstanding: true,
        },
      });

    /*
     * Build maps:
     * employeeId -> salary
     * employeeId -> remainingOutstanding
     *
     * Employees not found here will get 0
     * on the frontend (new employee rule).
     */
    const salaryMap = {};
    const remainingOutstandingMap = {};

    for (const record of previousRecords) {
      const empId = String(record.employeeId).trim();
      salaryMap[empId] =
        Number(record.salary);
      remainingOutstandingMap[empId] =
        Number(record.remainingOutstanding);
    }

    return res.json({
      success: true,
      year,
      month,
      previousYear,
      previousMonth,
      salaryMap,
      remainingOutstandingMap,
    });

  } catch (error) {
    console.error(
      "Salary prefill error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch salary prefill.",
    });
  }
});

export default router;