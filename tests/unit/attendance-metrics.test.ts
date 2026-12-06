/**
 * Unit tests for endpoint-based attendance metrics (independent IN & OUT evaluation).
 */

jest.mock('../../src/config/env', () => ({
  config: {
    attendance: { lateGraceMinutes: 5, overtimeThresholdMinutes: 30, aiConfidenceThreshold: 0.75 },
    isDev: false,
    isProd: false,
    isTest: true,
  },
}));

import { computeEndpointAttendanceMetrics, ScheduleWindow } from '../../src/modules/attendance/attendance-metrics';

const monToFriSchedules: ScheduleWindow[] = [
  {
    weekday: 'MONDAY',
    isWorkday: true,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'TUESDAY',
    isWorkday: true,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'WEDNESDAY',
    isWorkday: true,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'THURSDAY',
    isWorkday: true,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'FRIDAY',
    isWorkday: true,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'SATURDAY',
    isWorkday: false,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
  {
    weekday: 'SUNDAY',
    isWorkday: false,
    scheduledInTime: '09:00',
    scheduledOutTime: '18:00',
    isOvernightShift: false,
    graceMinutes: 5,
  },
];

describe('computeEndpointAttendanceMetrics', () => {
  // 2026-12-03 is a Thursday
  const thursday = new Date('2026-12-03T00:00:00.000Z');
  // 2026-12-05 is a Saturday
  const saturday = new Date('2026-12-05T00:00:00.000Z');

  it('evaluates early IN and overtime OUT independently', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T08:45:00.000Z'),
        lastCheckOut: new Date('2026-12-03T18:35:00.000Z'),
        workingMinutes: 590,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );

    expect(metrics.inStatus).toBe('EARLY');
    expect(metrics.earlyInMinutes).toBe(15);
    expect(metrics.outStatus).toBe('OVERTIME');
    expect(metrics.lateOutMinutes).toBe(35);
    expect(metrics.overallNetMinutes).toBe(50);
    expect(metrics.overallLabel).toBe('Extra (+50m)');
  });

  it('shows overtime at Check-Out even when Check-In was late (does not subtract across endpoints)', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T09:20:00.000Z'),
        lastCheckOut: new Date('2026-12-03T18:25:00.000Z'),
        workingMinutes: 545,
        scheduledMinutes: 540,
        lateMinutes: 15,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );

    expect(metrics.inStatus).toBe('LATE');
    expect(metrics.earlyInMinutes).toBe(0);
    expect(metrics.outStatus).toBe('OVERTIME');
    expect(metrics.lateOutMinutes).toBe(25);
    expect(metrics.overallNetMinutes).toBe(5);
    expect(metrics.overallLabel).toBe('Extra (+5m)');
  });

  it('flags early OUT at Check-Out even when Early IN covers total worked hours', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T08:30:00.000Z'),
        lastCheckOut: new Date('2026-12-03T17:40:00.000Z'),
        workingMinutes: 550,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 15,
      },
      monToFriSchedules
    );

    expect(metrics.inStatus).toBe('EARLY');
    expect(metrics.earlyInMinutes).toBe(30);
    expect(metrics.outStatus).toBe('EARLY');
    expect(metrics.lateOutMinutes).toBe(0);
    expect(metrics.overallNetMinutes).toBe(10);
    expect(metrics.overallLabel).toBe('Extra (+10m)');
  });

  it('treats punches within grace window as ON_TIME and Full Shift overall', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T09:03:00.000Z'),
        lastCheckOut: new Date('2026-12-03T17:58:00.000Z'),
        workingMinutes: 535,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );

    expect(metrics.inStatus).toBe('ON_TIME');
    expect(metrics.outStatus).toBe('ON_TIME');
    expect(metrics.overallNetMinutes).toBe(-5);
    expect(metrics.overallLabel).toBe('Full Shift');
  });

  it('marks Short overall when worked minutes fall beyond grace deficit', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T09:15:00.000Z'),
        lastCheckOut: new Date('2026-12-03T17:30:00.000Z'),
        workingMinutes: 495,
        scheduledMinutes: 540,
        lateMinutes: 10,
        earlyDepartureMinutes: 25,
      },
      monToFriSchedules
    );

    expect(metrics.inStatus).toBe('LATE');
    expect(metrics.outStatus).toBe('EARLY');
    expect(metrics.overallNetMinutes).toBe(-45);
    expect(metrics.overallLabel).toBe('Short (-45m)');
  });

  it('supports overnight shift Check-Out overtime on next calendar day', () => {
    const nightSchedules: ScheduleWindow[] = [
      {
        weekday: 'THURSDAY',
        isWorkday: true,
        scheduledInTime: '22:00',
        scheduledOutTime: '06:00',
        isOvernightShift: true,
        graceMinutes: 5,
      },
    ];

    const metrics = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T21:50:00.000Z'),
        lastCheckOut: new Date('2026-12-04T06:20:00.000Z'),
        workingMinutes: 510,
        scheduledMinutes: 480,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      nightSchedules
    );

    expect(metrics.inStatus).toBe('EARLY');
    expect(metrics.earlyInMinutes).toBe(10);
    expect(metrics.outStatus).toBe('OVERTIME');
    expect(metrics.lateOutMinutes).toBe(20);
    expect(metrics.overallLabel).toBe('Extra (+30m)');
  });

  it('marks non-workday attendance as Off-Day Extra', () => {
    const metrics = computeEndpointAttendanceMetrics(
      {
        date: saturday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-05T10:00:00.000Z'),
        lastCheckOut: new Date('2026-12-05T13:00:00.000Z'),
        workingMinutes: 180,
        scheduledMinutes: 0,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );

    expect(metrics.isWorkday).toBe(false);
    expect(metrics.inStatus).toBe('ON_TIME');
    expect(metrics.outStatus).toBe('OVERTIME');
    expect(metrics.lateOutMinutes).toBe(180);
    expect(metrics.overallLabel).toBe('Off-Day Extra (+3h)');
  });

  it('handles Checked In, On Leave, and Absent records cleanly', () => {
    const checkedIn = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T08:50:00.000Z'),
        lastCheckOut: null,
        workingMinutes: null,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );
    expect(checkedIn.inStatus).toBe('EARLY');
    expect(checkedIn.earlyInMinutes).toBe(10);
    expect(checkedIn.outStatus).toBeNull();
    expect(checkedIn.overallLabel).toBe('Checked In');

    const onLeave = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'LEAVE',
        firstCheckIn: null,
        lastCheckOut: null,
        workingMinutes: null,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );
    expect(onLeave.inStatus).toBeNull();
    expect(onLeave.outStatus).toBeNull();
    expect(onLeave.overallLabel).toBe('On Leave');

    const absent = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'ABSENT',
        firstCheckIn: null,
        lastCheckOut: null,
        workingMinutes: null,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );
    expect(absent.overallLabel).toBe('Absent');
  });

  it('exposes lateInMinutes, earlyOutMinutes, and falls back when schedules are missing', () => {
    const withSchedule = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T09:15:00.000Z'),
        lastCheckOut: new Date('2026-12-03T17:30:00.000Z'),
        workingMinutes: 495,
        scheduledMinutes: 540,
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
      },
      monToFriSchedules
    );
    expect(withSchedule.inStatus).toBe('LATE');
    expect(withSchedule.lateInMinutes).toBe(10);
    expect(withSchedule.outStatus).toBe('EARLY');
    expect(withSchedule.earlyOutMinutes).toBe(25);

    const noScheduleFallback = computeEndpointAttendanceMetrics(
      {
        date: thursday,
        status: 'PRESENT',
        firstCheckIn: new Date('2026-12-03T09:20:00.000Z'),
        lastCheckOut: new Date('2026-12-03T18:45:00.000Z'),
        workingMinutes: 565,
        scheduledMinutes: 540,
        lateMinutes: 15,
        earlyDepartureMinutes: 0,
        overtimeMinutes: 15,
      },
      []
    );
    expect(noScheduleFallback.inStatus).toBe('LATE');
    expect(noScheduleFallback.lateInMinutes).toBe(15);
    expect(noScheduleFallback.outStatus).toBe('OVERTIME');
    expect(noScheduleFallback.lateOutMinutes).toBe(15);
    expect(noScheduleFallback.overallLabel).toBe('Extra (+25m)');
  });
});
