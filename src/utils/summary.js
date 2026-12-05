export function calculateSummary(processedEmployees) {
  let grossSalary = 0;
  let bonus = 0;
  let commission = 0;
  let wholesale = 0;
  let leaveDeduction = 0;
  let monthlyAdvance = 0;
  let clothTaken = 0;
  let additionalAdvance = 0;
  let monthLess = 0;
  let deductions = 0;
  let netPayroll = 0;

  for (const emp of processedEmployees) {
    grossSalary += emp.grossSalary || 0;
    bonus += emp.bonus || 0;
    commission += emp.commission || 0;
    wholesale += emp.wholesale || 0;
    leaveDeduction += emp.leaveDeduction || 0;
    monthlyAdvance += emp.monthlyAdvance || 0;
    clothTaken += emp.clothTaken || 0;
    additionalAdvance += emp.additionalAdvance || 0;
    monthLess += emp.monthLess || 0;
    deductions += emp.deductions || 0;
    netPayroll += emp.finalSalary || 0;
  }

  return {
    employees: processedEmployees.length,
    grossSalary,
    bonus,
    commission,
    wholesale,
    leaveDeduction,
    monthlyAdvance,
    clothTaken,
    additionalAdvance,
    monthLess,
    deductions,
    netPayroll,
  };
}