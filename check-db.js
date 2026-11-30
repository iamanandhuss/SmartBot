const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

async function main() {
  const messages = await p.telegramMessage.findMany({
    take: 10,
    orderBy: { receivedAt: 'desc' },
    select: {
      id: true,
      telegramUserId: true,
      username: true,
      firstName: true,
      text: true,
      messageDate: true,
      parseStatus: true,
      employeeId: true,
    }
  });
  console.log('=== TELEGRAM MESSAGES ===');
  console.log(JSON.stringify(messages, null, 2));

  const employees = await p.employee.findMany();
  console.log('\n=== EMPLOYEES ===');
  console.log(JSON.stringify(employees, null, 2));

  const events = await p.attendanceEvent.findMany({ take: 10, orderBy: { createdAt: 'desc' } });
  console.log('\n=== ATTENDANCE EVENTS ===');
  console.log(JSON.stringify(events, null, 2));

  await p.$disconnect();
}

main().catch(e => { console.error(e); process.exit(1); });
