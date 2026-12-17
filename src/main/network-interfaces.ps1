$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
# Avoid loading two large PowerShell modules on every cold start. Read the
# same local CIM providers and keep hidden adapters and both address families.
# No interface, route or DNS setting is changed by either query.
$namespace = 'root/StandardCimv2'
$session = $null
$options = $null
try {
    $options = New-Object Microsoft.Management.Infrastructure.Options.CimOperationOptions
    $options.SetCustomOption('IncludeHidden', $true, $true)
    $session = [Microsoft.Management.Infrastructure.CimSession]::Create([NullString]::Value)
    $adapters = @($session.EnumerateInstances($namespace, 'MSFT_NetAdapter', $options))
    $ipInterfaces = @($session.QueryInstances($namespace, 'WQL', 'SELECT * FROM MSFT_NetIPInterface WHERE ConnectionState=1'))
    $routes = @($session.QueryInstances($namespace, 'WQL', "SELECT * FROM MSFT_NetRoute WHERE DestinationPrefix='0.0.0.0/0' OR DestinationPrefix='::/0'"))
} catch {
    # Older providers or restricted PowerShell sessions can require cmdlets.
    $adapters = @(Get-NetAdapter -IncludeHidden)
    $ipInterfaces = @(Get-NetIPInterface -ConnectionState Connected)
    $routes = @(Get-NetRoute | Where-Object { $_.DestinationPrefix -in @('0.0.0.0/0', '::/0') })
} finally {
    if ($null -ne $session) { $session.Dispose() }
    if ($null -ne $options) { $options.Dispose() }
}
$rows = @(
    foreach ($adapter in $adapters) {
        # NetAdapter's Status 'Up' maps to InterfaceOperationalStatus 1.
        if ($adapter.InterfaceOperationalStatus -ne 1) { continue }
        $ipRows = @($ipInterfaces | Where-Object { $_.InterfaceIndex -eq $adapter.InterfaceIndex })
        $metrics = @(
            foreach ($route in $routes | Where-Object { $_.InterfaceIndex -eq $adapter.InterfaceIndex }) {
                $ipRow = $ipRows | Where-Object { $_.AddressFamily -eq $route.AddressFamily } | Select-Object -First 1
                if ($null -ne $ipRow) { [int]$route.RouteMetric + [int]$ipRow.InterfaceMetric }
            }
        )
        [PSCustomObject]@{
            name = [string]$adapter.Name
            index = [int]$adapter.InterfaceIndex
            physical = [bool]$adapter.HardwareInterface -and -not [bool]$adapter.Virtual
            defaultRoute = $metrics.Count -gt 0
            metric = if ($metrics.Count -gt 0) { [int]($metrics | Measure-Object -Minimum).Minimum } else { 2147483647 }
        }
    }
)
ConvertTo-Json -InputObject $rows -Compress -Depth 3
