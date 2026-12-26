// Sorted UTC timestamps can have gaps in the history. At a midpoint, keep the earlier day.
export function nearestForecastDay(times: number[], target: number) {
  let left = 0, right = times.length - 1
  while (left < right) {
    const mid = Math.floor((left + right) / 2)
    if (target - times[mid]! <= times[mid + 1]! - target) right = mid
    else left = mid + 1
  }
  return left
}
