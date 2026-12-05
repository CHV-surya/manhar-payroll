// Round to nearest rupee
const round = (value) => Math.round(value);

// Monthly Salary / 30
export function calculateDailySalary(monthlySalary) {
  return round(monthlySalary / 30);
}

// Weekly Off Pay
export function calculateWeeklyOffPay(
  dailySalary,
  weeklyOff,
  leavesTaken = 0
) {
  if (leavesTaken >= 8) {
    return 0;
  }
  return round(dailySalary * weeklyOff);
}

// Perfect Attendance Bonus (0 leaves = 2 days)
export function calculateBonus(
  dailySalary,
  leavesTaken
) {
  return leavesTaken === 0 ? round(dailySalary * 2) : 0;
}

// Leave Deduction (1-5: actual; 6-7: actual + 2 penalty; 8+: handled via attendance-based salary)
export function calculateLeaveDeduction(
  dailySalary,
  leavesTaken
) {
  if (leavesTaken === 0 || leavesTaken >= 8) {
    return 0;
  }
  const penaltyDays = leavesTaken >= 6 ? 2 : 0;
  const totalDeductionDays = leavesTaken + penaltyDays;
  return round(totalDeductionDays * dailySalary);
}

// Main Payroll Function
export function calculatePayroll(
  employee
) {
  const monthlySalary = Number(employee.monthlySalary) || 0;
  const dailySalary =
    calculateDailySalary(monthlySalary);

  const workingDays = Number(employee.workingDays) || 0;
  const weeklyOff = Number(employee.weeklyOff) || 0;
  const leavesTaken = Number(employee.leavesTaken) || 0;

  const totalAttendance =
    workingDays +
    weeklyOff;

  const weeklyOffPay =
    calculateWeeklyOffPay(
      dailySalary,
      weeklyOff,
      leavesTaken
    );

  const bonus =
    calculateBonus(
      dailySalary,
      leavesTaken
    );

  const leaveDeduction =
    calculateLeaveDeduction(
      dailySalary,
      leavesTaken
    );

  const baseSalary =
    leavesTaken >= 8
      ? round(dailySalary * Math.max(0, workingDays - 2))
      : monthlySalary;

  const laborHoliday = Number(employee.laborHoliday) || 0;
  const laborHolidayPay = round(laborHoliday * dailySalary);

  const commission = Number(employee.commission) || 0;
  const wholesale = Number(employee.wholesale) || 0;

  // Gross Salary
  const grossSalary =
    baseSalary +
    weeklyOffPay +
    bonus +
    commission +
    wholesale +
    laborHolidayPay;

  // Future Database Support
  const previousOutstanding =
    Number(employee.previousOutstanding) || 0;

  const ob = Number(employee.ob) || 0;
  const effectivePreviousOutstanding =
    ob > 0 ? ob : previousOutstanding;
  const additionalAdvance = Number(employee.additionalAdvance) || 0;
  const monthLess = Number(employee.monthLess) || 0;
  const monthlyAdvance = Number(employee.monthlyAdvance) || 0;
  const clothTaken = Number(employee.clothTaken) || 0;

  // Total Outstanding Loan
  const outstandingLoan =
    effectivePreviousOutstanding +
    additionalAdvance;

  // Base Remaining Outstanding Loan
  const baseRemainingOutstanding =
    Math.max(
      outstandingLoan -
        monthLess,
      0
    );

  // Salary Deductions
  const deductions =
    leaveDeduction +
    monthlyAdvance +
    clothTaken +
    monthLess;

  // Final Salary
  const finalSalary =
    grossSalary -
    deductions;

  // Apply Negative Final Salary Adjustment
  const remainingOutstanding =
    finalSalary < 0
      ? baseRemainingOutstanding + Math.abs(finalSalary)
      : baseRemainingOutstanding;

  return {
    ...employee,

    dailySalary,

    workingDays,

    weeklyOff,

    totalAttendance,

    weeklyOffPay,

    bonus,

    laborHoliday,

    laborHolidayPay,

    previousOutstanding,

    outstandingLoan,

    ob,

    remainingOutstanding,

    leaveDeduction,

    deductions,

    grossSalary,

    finalSalary: round(finalSalary),
  };
}